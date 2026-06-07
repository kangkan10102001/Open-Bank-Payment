// services/payment-service/src/__tests__/payments.test.js
'use strict';

const request  = require('supertest');
const app      = require('../index');

// Mock DB and JWT
jest.mock('../../../../shared/lib/db', () => ({
  query:       jest.fn(),
  transaction: jest.fn(async (cb) => cb(jest.fn())),
  auditLog:    jest.fn(),
}));

jest.mock('../../../../shared/lib/jwt', () => ({
  verify: jest.fn(() => ({ sub: 'test-client', scope: 'payments' })),
  sign:   jest.fn(() => 'mock-token'),
}));

jest.mock('../services/eventPublisher', () => ({
  publishEvent: jest.fn(),
}));

const db = require('../../../../shared/lib/db');

const validPayload = {
  amount:        5000,
  currency:      'GBP',
  creditor_iban: 'GB29NWBK60161331926819',
  creditor_name: 'Test Creditor',
  reference:     'INV-001',
};

describe('POST /payments', () => {
  beforeEach(() => jest.clearAllMocks());

  it('returns 422 for missing required fields', async () => {
    const res = await request(app)
      .post('/payments')
      .set('Authorization', 'Bearer mock-token')
      .set('Idempotency-Key', 'test-key-1')
      .send({});
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('validation_error');
  });

  it('returns 422 for negative amount', async () => {
    const res = await request(app)
      .post('/payments')
      .set('Authorization', 'Bearer mock-token')
      .set('Idempotency-Key', 'test-key-2')
      .send({ ...validPayload, amount: -100 });
    expect(res.status).toBe(422);
  });

  it('returns 422 for invalid IBAN', async () => {
    const res = await request(app)
      .post('/payments')
      .set('Authorization', 'Bearer mock-token')
      .set('Idempotency-Key', 'test-key-3')
      .send({ ...validPayload, creditor_iban: 'INVALID' });
    expect(res.status).toBe(422);
  });

  it('returns 401 without auth token', async () => {
    const res = await request(app)
      .post('/payments')
      .set('Idempotency-Key', 'test-key-4')
      .send(validPayload);
    expect(res.status).toBe(401);
  });
});

describe('GET /payments/:id', () => {
  it('returns 404 for unknown payment', async () => {
    db.query.mockResolvedValueOnce([]);
    const res = await request(app)
      .get('/payments/txn_unknown')
      .set('Authorization', 'Bearer mock-token');
    expect(res.status).toBe(404);
  });

  it('returns payment object for valid id', async () => {
    db.query.mockResolvedValueOnce([{
      id: 'txn_abc123', status: 'SETTLED', amount: 5000,
      currency: 'GBP', creditor_iban: 'GB29...', creditor_name: 'Test',
      reference: 'INV-001', bank_ref: 'bank_ref_1',
      created_at: new Date(), updated_at: new Date(),
    }]);
    const res = await request(app)
      .get('/payments/txn_abc123')
      .set('Authorization', 'Bearer mock-token');
    expect(res.status).toBe(200);
    expect(res.body.id).toBe('txn_abc123');
    expect(res.body.status).toBe('SETTLED');
  });
});

describe('GET /payments', () => {
  it('returns paginated list', async () => {
    db.query
      .mockResolvedValueOnce([{ id: 'txn_1', status: 'SETTLED', amount: 1000, currency: 'GBP', creditor_iban: 'GB29...', creditor_name: 'A', reference: 'R', bank_ref: null, created_at: new Date(), updated_at: new Date() }])
      .mockResolvedValueOnce([{ count: '1' }]);
    const res = await request(app)
      .get('/payments?limit=10&offset=0')
      .set('Authorization', 'Bearer mock-token');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.total).toBe(1);
  });
});
