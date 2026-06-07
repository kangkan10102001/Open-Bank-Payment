# services/webhook-service/tests/test_main.py
import json
import pytest
from unittest.mock import AsyncMock, MagicMock, patch
from httpx import AsyncClient, ASGITransport
from main import app


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.mark.anyio
async def test_health():
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/health")
    assert resp.status_code == 200
    data = resp.json()
    assert data["status"] == "ok"
    assert data["service"] == "webhook-service"


@pytest.mark.anyio
async def test_register_webhook_missing_auth():
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post("/webhooks", json={"url": "https://example.com/hook", "events": ["payment.settled"]})
    # FastAPI returns 422 for missing required header
    assert resp.status_code in (401, 422)


@pytest.mark.anyio
async def test_publish_event_forbidden():
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post(
            "/events",
            json={"event": "payment.settled", "payload": {"txnId": "txn_123"}},
            headers={"x-internal-key": "wrong-key"},
        )
    assert resp.status_code == 403


def test_sign_payload():
    """HMAC signature should be deterministic and correct."""
    import hmac, hashlib, os
    os.environ["WEBHOOK_SECRET"] = "test-secret"
    from main import _sign
    body = b'{"event": "payment.settled"}'
    sig = _sign(body)
    expected = hmac.new(b"test-secret", body, hashlib.sha256).hexdigest()
    assert sig == expected


def test_sign_different_bodies_give_different_sigs():
    from main import _sign
    sig1 = _sign(b"body1")
    sig2 = _sign(b"body2")
    assert sig1 != sig2
