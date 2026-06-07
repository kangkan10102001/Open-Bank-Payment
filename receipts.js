// services/payment-service/src/routes/receipts.js
'use strict';

const router = require('express').Router();
const db     = require('../../../../shared/lib/db');
const logger = require('../../../../shared/lib/logger');

/**
 * GET /receipts/:txnId
 * Generate a plain-JSON receipt for a completed payment.
 * In production, render to PDF via puppeteer / pdfkit and store in S3.
 */
router.get('/:txnId', async (req, res, next) => {
  try {
    const [payment] = await db.query(
      `SELECT p.*, c.name AS client_name
         FROM payments p
         LEFT JOIN clients c ON c.id = p.client_id
        WHERE p.id = $1 AND p.client_id = $2`,
      [req.params.txnId, req.auth.sub]
    );

    if (!payment) return res.status(404).json({ error: 'not_found' });
    if (payment.status === 'PENDING') return res.status(409).json({ error: 'payment_not_complete', message: 'Receipt not available until payment settles' });

    await db.auditLog({
      actor:        req.auth.sub,
      action:       'RECEIPT_GENERATED',
      resourceType: 'payment',
      resourceId:   payment.id,
      result:       '200 OK',
      ip:           req.ip,
    });

    const receipt = {
      receipt_id:    `RCP-${payment.id.toUpperCase()}`,
      payment_id:    payment.id,
      status:        payment.status,
      amount:        (payment.amount / 100).toFixed(2),
      currency:      payment.currency,
      creditor_iban: maskIban(payment.creditor_iban),
      creditor_name: payment.creditor_name,
      reference:     payment.reference,
      bank_ref:      payment.bank_ref,
      issued_at:     new Date().toISOString(),
      settled_at:    payment.updated_at,
    };

    // Set headers to allow PDF rendering on frontend
    res.set('Content-Type', 'application/json');
    res.set('X-Receipt-Version', '1.0');
    res.json(receipt);
  } catch (err) {
    next(err);
  }
});

function maskIban(iban) {
  if (!iban || iban.length < 8) return iban;
  return iban.slice(0, 4) + '••••••••••••' + iban.slice(-4);
}

module.exports = router;
