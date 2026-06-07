// shared/lib/db.js
'use strict';

const { Pool } = require('pg');
const logger = require('./logger');

let pool;

function getPool() {
  if (!pool) {
    pool = new Pool({
      host: process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.DB_PORT || '5432', 10),
      database: process.env.DB_NAME || 'openbanking',
      user: process.env.DB_USER || 'postgres',
      password: process.env.DB_PASSWORD,
      ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false,
      min: parseInt(process.env.DB_POOL_MIN || '2', 10),
      max: parseInt(process.env.DB_POOL_MAX || '10', 10),
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
    });

    pool.on('error', (err) => {
      logger.error('Unexpected DB pool error', { error: err.message });
    });

    pool.on('connect', () => {
      logger.debug('New DB connection established');
    });
  }
  return pool;
}

/**
 * Execute a query with optional values. Returns rows.
 */
async function query(sql, values = []) {
  const start = Date.now();
  const client = await getPool().connect();
  try {
    const result = await client.query(sql, values);
    logger.debug('DB query executed', { sql: sql.slice(0, 80), duration: Date.now() - start });
    return result.rows;
  } catch (err) {
    logger.error('DB query error', { sql: sql.slice(0, 80), error: err.message });
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Run multiple statements in a single transaction.
 * Callback receives a `query(sql, values)` bound to the transaction client.
 */
async function transaction(callback) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await callback((sql, values) => client.query(sql, values));
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Write an immutable audit log entry.
 */
async function auditLog({ actor, action, resourceType, resourceId, metadata = {}, result, ip }) {
  await query(
    `INSERT INTO audit_log (actor, action, resource_type, resource_id, metadata, result, ip, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())`,
    [actor, action, resourceType, resourceId, JSON.stringify(metadata), result, ip]
  );
}

async function close() {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

module.exports = { query, transaction, auditLog, close };
