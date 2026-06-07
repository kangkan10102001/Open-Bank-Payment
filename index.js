// services/payout-service/src/index.js
'use strict';

process.env.SERVICE_NAME = 'payout-service';

const express = require('express');
const helmet  = require('helmet');
const cors    = require('cors');
const { v4: uuidv4 } = require('uuid');
const Joi     = require('joi');
const logger  = require('../../../shared/lib/logger');
const db      = require('../../../shared/lib/db');
const jwt     = require('../../../shared/lib/jwt');
const { idempotencyMiddleware } = require('../../../shared/lib/idempotency');

const app  = express();
const PORT = process.env.PAYOUT_SERVICE_PORT || 3003;

app.use(helmet());
app.use(cors());
app.use(express.json());

// Auth middleware
app.use((req, res, next) => {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/, '');
  if (!token) return res.status(401).json({ error: 'missing_token' });
  try { req.auth = jwt.verify(token); next(); }
  catch (e) { res.status(401).json({ error: 'invalid_token' }); }
});

app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'payout-service' }));

const payoutSchema = Joi.object({
  amount:           Joi.number().integer().positive().required(),
  currency:         Joi.string().length(3).default('GBP'),
  beneficiary_iban: Joi.string().required(),
  beneficiary_name: Joi.string().required(),
  reference:        Joi.string().max(35).required(),
  batch_id:         Joi.string().optional(),
});

/** POST /payouts — create a single payout */
app.post('/', idempotencyMiddleware, async (req, res, next) => {
  try {
    const { error, value } = payoutSchema.validate(req.body);
    if (error) return res.status(422).json({ error: 'validation_error', details: error.details });

    const id = `po_${uuidv4().replace(/-/g, '').slice(0, 12)}`;
    await db.transaction(async (q) => {
      await q(
        `INSERT INTO payouts (id,client_id,amount,currency,beneficiary_iban,beneficiary_name,reference,batch_id,status,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'PENDING',NOW())`,
        [id, req.auth.sub, value.amount, value.currency, value.beneficiary_iban, value.beneficiary_name, value.reference, value.batch_id]
      );
      await q(`INSERT INTO audit_log (actor,action,resource_type,resource_id,result,created_at) VALUES ($1,'PAYOUT_CREATED','payout',$2,'201 CREATED',NOW())`,
        [req.auth.sub, id]);
    });

    logger.info('Payout created', { id, amount: value.amount });
    res.status(201).json({ id, status: 'PENDING', ...value, created_at: new Date().toISOString() });
  } catch (err) { next(err); }
});

/** GET /payouts — list payouts */
app.get('/', async (req, res, next) => {
  try {
    const rows = await db.query(
      `SELECT * FROM payouts WHERE client_id=$1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      [req.auth.sub, parseInt(req.query.limit || '20', 10), parseInt(req.query.offset || '0', 10)]
    );
    res.json({ data: rows });
  } catch (err) { next(err); }
});

/** GET /payouts/:id */
app.get('/:id', async (req, res, next) => {
  try {
    const [row] = await db.query(`SELECT * FROM payouts WHERE id=$1 AND client_id=$2`, [req.params.id, req.auth.sub]);
    if (!row) return res.status(404).json({ error: 'not_found' });
    res.json(row);
  } catch (err) { next(err); }
});

app.use((err, _req, res, _next) => {
  logger.error('Payout service error', { error: err.message });
  res.status(500).json({ error: 'internal_error' });
});

app.listen(PORT, () => logger.info(`Payout service listening on :${PORT}`));
module.exports = app;
