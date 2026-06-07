# 🏦 Open Banking Payment Integration

> Production-ready microservices system for direct bank-to-bank payments using OAuth2, SCA, and Open Banking APIs (PSD2 compliant).

[![CI/CD](https://github.com/kangkan10102001/open-banking-payment/actions/workflows/ci.yml/badge.svg)](https://github.com/kangkan10102001/open-banking-payment/actions)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-18+-brightgreen)](https://nodejs.org)
[![Python](https://img.shields.io/badge/Python-3.11+-blue)](https://python.org)
[![Docker](https://img.shields.io/badge/Docker-ready-blue)](https://docker.com)

---

## 📐 Architecture

```
                        ┌─────────────────────────────────────────┐
                        │              API Gateway                 │
                        │         (Node.js / Express)              │
                        └────────┬────────┬────────┬──────────────┘
                                 │        │        │
               ┌─────────────────┘        │        └──────────────────┐
               ▼                          ▼                           ▼
   ┌───────────────────┐   ┌───────────────────────┐   ┌─────────────────────┐
   │   Auth Service    │   │   Payment Service     │   │   Payout Service    │
   │  (OAuth2 + SCA)   │   │  (initiate/status)    │   │  (batch payouts)    │
   │   Node.js         │   │   Node.js             │   │   Node.js           │
   └───────────────────┘   └───────────────────────┘   └─────────────────────┘
                                       │
                          ┌────────────┴────────────┐
                          ▼                         ▼
              ┌───────────────────┐    ┌────────────────────────┐
              │  Webhook Service  │    │     PostgreSQL DB       │
              │  (events/retry)   │    │  (payments, audit log)  │
              │   Python/FastAPI  │    └────────────────────────┘
              └───────────────────┘
```

## 🗂️ Repository Structure

```
open-banking-payment/
├── services/
│   ├── auth-service/          # OAuth2 Authorization Code + PKCE + SCA
│   ├── payment-service/       # Payment initiation, status, receipts
│   ├── payout-service/        # Batch payouts management
│   └── webhook-service/       # Event webhooks with retry logic
├── gateway/                   # API Gateway with rate limiting & routing
├── frontend/                  # React dashboard (TypeScript)
├── shared/lib/                # Shared utilities, JWT helpers, DB client
├── infra/
│   ├── docker/                # Docker Compose for local dev
│   ├── k8s/                   # Kubernetes manifests
│   └── terraform/             # AWS/GCP IaC
└── .github/workflows/         # CI/CD pipelines
```

## 🚀 Quick Start

### Prerequisites
- Node.js 18+, Python 3.11+, Docker, PostgreSQL 15+

### 1. Clone & Install
```bash
git clone https://github.com/kangkan10102001/open-banking-payment.git
cd open-banking-payment
cp .env.example .env   # fill in your credentials
```

### 2. Start with Docker Compose
```bash
docker-compose -f infra/docker/docker-compose.yml up --build
```

### 3. Run DB Migrations
```bash
cd services/payment-service && npm run migrate
```

### 4. Access
| Service | URL |
|---|---|
| API Gateway | http://localhost:3000 |
| Auth Service | http://localhost:3001 |
| Payment Service | http://localhost:3002 |
| Webhook Service | http://localhost:8000 |
| Frontend Dashboard | http://localhost:5173 |

---

## 🔑 Key Features

| Feature | Description |
|---|---|
| **OAuth2 + PKCE** | Authorization Code flow with code challenge, PSD2 SCA enforcement |
| **Idempotency** | All payment endpoints accept `Idempotency-Key` header |
| **Audit Logging** | Every action logged to immutable `audit_log` table |
| **Webhook Delivery** | Signed events with exponential backoff retry (up to 5x) |
| **Receipt Generation** | PDF receipts per transaction via `/receipts/:txn_id` |
| **Rate Limiting** | Per-client sliding window at the gateway layer |
| **Microservices** | Independent deployable services with health checks |

---

## 📡 API Reference

### Auth Service `POST /auth/token`
```json
{ "grant_type": "authorization_code", "code": "...", "code_verifier": "..." }
```

### Initiate Payment `POST /payments`
```json
{
  "amount": 50000,
  "currency": "GBP",
  "creditor_iban": "GB29NWBK60161331926819",
  "reference": "INV-2026-001",
  "idempotency_key": "idem_abc123"
}
```

### Get Payment Status `GET /payments/:id`
### List Payouts `GET /payouts`
### Webhook Config `POST /webhooks`

Full OpenAPI spec: [`gateway/openapi.yaml`](gateway/openapi.yaml)

---

## 🧪 Testing
```bash
# Unit tests
npm test

# Integration tests (requires Docker)
npm run test:integration

# Python webhook service
cd services/webhook-service && pytest
```

## 🛡️ Security
- All tokens signed with RS256 (asymmetric JWTs)
- mTLS between microservices
- Secrets via AWS Secrets Manager / GCP Secret Manager
- PCI-DSS logging: no card data stored, audit trail immutable

## 📄 License
MIT © [Kangkan Patowary](https://github.com/kangkan10102001)
