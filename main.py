# services/webhook-service/main.py
"""
Webhook Service — receives internal payment events and delivers them
to registered client endpoints with HMAC-signed payloads and exponential
backoff retry (up to MAX_RETRIES attempts).
"""

import asyncio
import hashlib
import hmac
import json
import logging
import os
import time
import uuid
from datetime import datetime, timezone
from typing import Optional

import httpx
from fastapi import BackgroundTasks, FastAPI, HTTPException, Request, Header
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, HttpUrl
import asyncpg

logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(name)s %(message)s")
log = logging.getLogger("webhook-service")

app = FastAPI(title="Webhook Service", version="1.0.0")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])

MAX_RETRIES   = int(os.getenv("WEBHOOK_MAX_RETRIES", "5"))
WEBHOOK_SECRET = os.getenv("WEBHOOK_SECRET", "changeme")
DB_DSN         = os.getenv("DATABASE_URL", "postgresql://postgres:password@localhost/openbanking")

db_pool: Optional[asyncpg.Pool] = None


# ─── Lifecycle ───────────────────────────────────────────────────────────────

@app.on_event("startup")
async def startup():
    global db_pool
    db_pool = await asyncpg.create_pool(DB_DSN, min_size=2, max_size=10)
    log.info("Webhook service started")


@app.on_event("shutdown")
async def shutdown():
    if db_pool:
        await db_pool.close()


# ─── Models ──────────────────────────────────────────────────────────────────

class RegisterWebhookRequest(BaseModel):
    url: HttpUrl
    events: list[str]
    description: Optional[str] = None


class PublishEventRequest(BaseModel):
    event: str
    payload: dict


# ─── Endpoints ───────────────────────────────────────────────────────────────

@app.get("/health")
async def health():
    return {"status": "ok", "service": "webhook-service", "ts": datetime.now(timezone.utc).isoformat()}


@app.post("/webhooks", status_code=201)
async def register_webhook(body: RegisterWebhookRequest, authorization: str = Header(...)):
    client_id = _verify_token(authorization)
    webhook_id = f"wh_{uuid.uuid4().hex[:12]}"

    async with db_pool.acquire() as conn:
        await conn.execute(
            """INSERT INTO webhooks (id, client_id, url, events, description, created_at)
               VALUES ($1, $2, $3, $4, $5, NOW())""",
            webhook_id, client_id, str(body.url), json.dumps(body.events), body.description
        )

    log.info("Webhook registered", extra={"webhook_id": webhook_id, "client_id": client_id})
    return {"id": webhook_id, "url": str(body.url), "events": body.events}


@app.get("/webhooks")
async def list_webhooks(authorization: str = Header(...)):
    client_id = _verify_token(authorization)
    async with db_pool.acquire() as conn:
        rows = await conn.fetch("SELECT * FROM webhooks WHERE client_id = $1 AND deleted_at IS NULL", client_id)
    return [dict(r) for r in rows]


@app.delete("/webhooks/{webhook_id}", status_code=204)
async def delete_webhook(webhook_id: str, authorization: str = Header(...)):
    client_id = _verify_token(authorization)
    async with db_pool.acquire() as conn:
        result = await conn.execute(
            "UPDATE webhooks SET deleted_at = NOW() WHERE id = $1 AND client_id = $2",
            webhook_id, client_id
        )
    if result == "UPDATE 0":
        raise HTTPException(status_code=404, detail="Webhook not found")


@app.post("/events")
async def publish_event(body: PublishEventRequest, background_tasks: BackgroundTasks, x_internal_key: str = Header(...)):
    """Internal endpoint called by payment/payout services to fan out events."""
    if x_internal_key != os.getenv("INTERNAL_API_KEY", "internal-secret"):
        raise HTTPException(status_code=403, detail="Forbidden")

    event_id = f"evt_{uuid.uuid4().hex[:16]}"
    timestamp = datetime.now(timezone.utc).isoformat()

    async with db_pool.acquire() as conn:
        # Find all matching webhook subscriptions
        rows = await conn.fetch(
            "SELECT id, client_id, url FROM webhooks WHERE events @> $1::jsonb AND deleted_at IS NULL",
            json.dumps([body.event])
        )

    log.info(f"Publishing event {body.event} to {len(rows)} subscribers", extra={"event_id": event_id})

    for row in rows:
        background_tasks.add_task(
            deliver_webhook,
            webhook_id=row["id"],
            client_id=row["client_id"],
            url=row["url"],
            event=body.event,
            event_id=event_id,
            payload={**body.payload, "event": body.event, "id": event_id, "created": timestamp},
        )

    return {"event_id": event_id, "subscribers": len(rows)}


@app.get("/deliveries/{webhook_id}")
async def get_deliveries(webhook_id: str, authorization: str = Header(...)):
    client_id = _verify_token(authorization)
    async with db_pool.acquire() as conn:
        rows = await conn.fetch(
            "SELECT * FROM webhook_deliveries WHERE webhook_id = $1 AND client_id = $2 ORDER BY created_at DESC LIMIT 50",
            webhook_id, client_id
        )
    return [dict(r) for r in rows]


# ─── Delivery with retry ──────────────────────────────────────────────────────

async def deliver_webhook(*, webhook_id, client_id, url, event, event_id, payload):
    body_bytes = json.dumps(payload).encode()
    signature  = _sign(body_bytes)

    headers = {
        "Content-Type":          "application/json",
        "X-Webhook-Signature":   f"sha256={signature}",
        "X-Webhook-Event":       event,
        "X-Webhook-Delivery-Id": event_id,
        "User-Agent":            "PayBridge-Webhooks/1.0",
    }

    for attempt in range(1, MAX_RETRIES + 1):
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                resp = await client.post(url, content=body_bytes, headers=headers)
                success = 200 <= resp.status_code < 300

            await _record_delivery(webhook_id, client_id, event_id, event, url, resp.status_code, attempt, success)

            if success:
                log.info(f"Webhook delivered", extra={"event_id": event_id, "attempt": attempt, "status": resp.status_code})
                return

            log.warning(f"Webhook delivery failed", extra={"event_id": event_id, "attempt": attempt, "status": resp.status_code})

        except Exception as exc:
            log.error(f"Webhook delivery exception", extra={"event_id": event_id, "attempt": attempt, "error": str(exc)})
            await _record_delivery(webhook_id, client_id, event_id, event, url, 0, attempt, False, str(exc))

        if attempt < MAX_RETRIES:
            backoff = min(2 ** attempt, 60)  # exponential backoff, cap at 60s
            await asyncio.sleep(backoff)

    log.error(f"Webhook delivery exhausted retries", extra={"event_id": event_id, "url": url})


async def _record_delivery(webhook_id, client_id, event_id, event, url, status_code, attempt, success, error=None):
    async with db_pool.acquire() as conn:
        await conn.execute(
            """INSERT INTO webhook_deliveries
               (id, webhook_id, client_id, event_id, event, url, status_code, attempt, success, error, created_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW())""",
            f"del_{uuid.uuid4().hex[:12]}", webhook_id, client_id, event_id,
            event, url, status_code, attempt, success, error
        )


# ─── Helpers ─────────────────────────────────────────────────────────────────

def _sign(body: bytes) -> str:
    return hmac.new(WEBHOOK_SECRET.encode(), body, hashlib.sha256).hexdigest()


def _verify_token(authorization: str) -> str:
    """Stub: verify internal JWT and return client_id. Replace with shared JWT library call."""
    if not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing bearer token")
    # In production: call jwt.verify() from shared library
    return "mock-client-id"
