// services/payment-service/src/routes/payments.js
'use strict';

const router = require('express').Router();
const { v4: uuidv4 } = require('uuid');
const Joi    = require('joi');
const axios  = require('axios');
const db     = require('../../../../shared/lib/db');
const logger = require('../../../../shared/lib/logger');
const { idempotencyMiddleware } = require('../../../../shared/lib/idempotency');
const { publishEvent } = require('../services/eventPublisher');

const BANK_API = process.env.OPEN_BANKING_BASE_URL;

// ─── Validation schemas ──────────────────────────────────────────────────────

const initiateSchema = Joi.object({
  amount:         Joi.number().integer().positive().max(10_000_000).required(),
  currency:       Joi.string().length(3).uppercase().default('GBP'),
  creditor_iban:  Joi.string().pattern(/^[A-Z]{2}\d{2}[A-Z0-9]{4,30}$/).required(),
  creditor_name:  Joi.string().max(70).required(),
  reference:      Joi.string().max(35).required(),
  end_to_end_ref: Joi.string().max(35).optional(),
});

// ─── Routes ──────────────────────────────────────────────────────────────────

/**
 * POST /payments
 * Initiate a bank-to-bank payment.
 */
router.post('/', idempotencyMiddleware, async (req, res, next) => {
  try {
    const { error, value } = initiateSchema.validate(req.body);
    if (error) return res.status(422).json({ error: 'validation_error', details: error.details });

    const txnId      = `txn_${uuidv4().replace(/-/g, '').slice(0, 12)}`;
    const clientId   = req.auth.sub;
    const endToEndRef = value.end_to_end_ref || txnId;

    // Persist in PENDING state first (2-phase: persist then submit)
    await db.transaction(async (q) => {
      await q(
        `INSERT INTO payments
           (id, client_id, amount, currency, creditor_iban, creditor_name, reference, end_to_end_ref, status, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'PENDING',NOW())`,
        [txnId, clientId, value.amount, value.currency, value.creditor_iban, value.creditor_name, value.reference, endToEndRef]
      );
      await q(
        `INSERT INTO audit_log (actor, action, resource_type, resource_id, metadata, result, created_at)
         VALUES ($1,'PAYMENT_INITIATED','payment',$2,$3,'201 CREATED',NOW())`,
        [clientId, txnId, JSON.stringify({ amount: value.amount, currency: value.currency })]
      );
    });

    // Submit to bank Open Banking API
    let bankRef, finalStatus;
    try {
      const bankResp = await axios.post(
        `${BANK_API}/open-banking/v3.1/pisp/domestic-payments`,
        buildBankPayload(txnId, value, endToEndRef),
        { headers: { Authorization: `Bearer ${req.bankToken}`, 'x-idempotency-key': txnId, 'Content-Type': 'application/json' }, timeout: 10000 }
      );
      bankRef     = bankResp.data?.Data?.DomesticPaymentId;
      finalStatus = bankResp.data?.Data?.Status || 'AcceptedSettlementInProcess';
    } catch (bankErr) {
      logger.error('Bank API error', { txnId, message: bankErr.message });
      finalStatus = 'Rejected';
    }

    const internalStatus = mapBankStatus(finalStatus);
    await db.query(`UPDATE payments SET status=$1, bank_ref=$2, updated_at=NOW() WHERE id=$3`, [internalStatus, bankRef, txnId]);

    // Publish webhook event
    await publishEvent('payment.initiated', { txnId, status: internalStatus, amount: value.amount, currency: value.currency, clientId });

    logger.info('Payment initiated', { txnId, status: internalStatus, amount: value.amount });

    res.status(201).json({
      id:       txnId,
      status:   internalStatus,
      bank_ref: bankRef,
      amount:   value.amount,
      currency: value.currency,
      reference: value.reference,
      created_at: new Date().toISOString(),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /payments/:id
 * Get payment status with polling support.
 */
router.get('/:id', async (req, res, next) => {
  try {
    const [payment] = await db.query(`SELECT * FROM payments WHERE id=$1 AND client_id=$2`, [req.params.id, req.auth.sub]);
    if (!payment) return res.status(404).json({ error: 'not_found', message: 'Payment not found' });

    // If processing, poll the bank for an update
    if (['PROCESSING', 'PENDING'].includes(payment.status) && payment.bank_ref) {
      try {
        const bankResp = await axios.get(
          `${BANK_API}/open-banking/v3.1/pisp/domestic-payments/${payment.bank_ref}`,
          { headers: { Authorization: `Bearer ${req.bankToken}` }, timeout: 5000 }
        );
        const newStatus = mapBankStatus(bankResp.data?.Data?.Status);
        if (newStatus !== payment.status) {
          await db.query(`UPDATE payments SET status=$1, updated_at=NOW() WHERE id=$2`, [newStatus, payment.id]);
          payment.status = newStatus;
          await publishEvent('payment.' + newStatus.toLowerCase(), { txnId: payment.id, status: newStatus });
        }
      } catch (_) { /* non-fatal */ }
    }

    res.json(formatPayment(payment));
  } catch (err) {
    next(err);
  }
});

/**
 * GET /payments
 * List payments for the authenticated client.
 */
router.get('/', async (req, res, next) => {
  try {
    const { status, limit = 20, offset = 0, from, to } = req.query;
    const conditions = ['client_id = $1'];
    const values     = [req.auth.sub];
    let   idx        = 2;

    if (status) { conditions.push(`status = $${idx++}`); values.push(status.toUpperCase()); }
    if (from)   { conditions.push(`created_at >= $${idx++}`); values.push(from); }
    if (to)     { conditions.push(`created_at <= $${idx++}`); values.push(to); }

    const rows = await db.query(
      `SELECT * FROM payments WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC LIMIT $${idx++} OFFSET $${idx}`,
      [...values, parseInt(limit, 10), parseInt(offset, 10)]
    );
    const [{ count }] = await db.query(`SELECT COUNT(*) FROM payments WHERE ${conditions.join(' AND ')}`, values.slice(0, idx - 3));

    res.json({ data: rows.map(formatPayment), total: parseInt(count, 10), limit: parseInt(limit, 10), offset: parseInt(offset, 10) });
  } catch (err) {
    next(err);
  }
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

function buildBankPayload(txnId, p, endToEndRef) {
  return {
    Data: {
      ConsentId: txnId,
      Initiation: {
        InstructionIdentification: txnId,
        EndToEndIdentification:    endToEndRef,
        InstructedAmount: { Amount: (p.amount / 100).toFixed(2), Currency: p.currency },
        CreditorAccount: { SchemeName: 'UK.OBIE.IBAN', Identification: p.creditor_iban, Name: p.creditor_name },
        RemittanceInformation: { Unstructured: p.reference },
      },
    },
    Risk: { PaymentContextCode: 'PartyToParty' },
  };
}

function mapBankStatus(bankStatus) {
  const map = {
    AcceptedSettlementCompleted:    'SETTLED',
    AcceptedSettlementInProcess:    'PROCESSING',
    AcceptedWithoutPosting:         'PROCESSING',
    AcceptedTechnicalValidation:    'PROCESSING',
    Pending:                        'PENDING',
    Rejected:                       'FAILED',
    Cancelled:                      'CANCELLED',
  };
  return map[bankStatus] || 'PENDING';
}

function formatPayment(p) {
  return {
    id:             p.id,
    status:         p.status,
    amount:         p.amount,
    currency:       p.currency,
    creditor_iban:  p.creditor_iban,
    creditor_name:  p.creditor_name,
    reference:      p.reference,
    bank_ref:       p.bank_ref,
    created_at:     p.created_at,
    updated_at:     p.updated_at,
  };
}

module.exports = router;
