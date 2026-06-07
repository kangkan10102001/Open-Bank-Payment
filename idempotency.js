// shared/lib/idempotency.js
'use strict';

const crypto = require('crypto');
const logger = require('./logger');

// In-memory store (replace with Redis in production via `ioredis`)
const store = new Map();

/**
 * Express middleware that enforces idempotency via `Idempotency-Key` header.
 * Caches responses for 24 h per key.
 */
function idempotencyMiddleware(req, res, next) {
  const key = req.headers['idempotency-key'];
  if (!key) return next();

  // Namespace by client ID + key so keys don't collide across clients
  const clientId = req.auth?.sub || req.ip;
  const cacheKey  = crypto.createHash('sha256').update(`${clientId}:${key}`).digest('hex');

  const cached = store.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    logger.info('Idempotency cache hit', { key, clientId });
    res.set('Idempotency-Key-Replay', 'true');
    return res.status(cached.status).json(cached.body);
  }

  // Monkey-patch res.json to capture the response
  const originalJson = res.json.bind(res);
  res.json = function (body) {
    if (res.statusCode < 500) {
      store.set(cacheKey, {
        status: res.statusCode,
        body,
        expiresAt: Date.now() + 24 * 60 * 60 * 1000,
      });
    }
    return originalJson(body);
  };

  next();
}

/**
 * Explicitly invalidate a cached key (e.g. after a payment reversal).
 */
function invalidate(clientId, key) {
  const cacheKey = crypto.createHash('sha256').update(`${clientId}:${key}`).digest('hex');
  store.delete(cacheKey);
}

module.exports = { idempotencyMiddleware, invalidate };
