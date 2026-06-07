// services/auth-service/src/routes/auth.js
'use strict';

const router  = require('express').Router();
const crypto  = require('crypto');
const axios   = require('axios');
const db      = require('../../../../shared/lib/db');
const jwt     = require('../../../../shared/lib/jwt');
const logger  = require('../../../../shared/lib/logger');

const BANK_AUTH_URL    = process.env.OPEN_BANKING_BASE_URL + '/oauth2/authorize';
const BANK_TOKEN_URL   = process.env.OPEN_BANKING_BASE_URL + '/oauth2/token';
const REDIRECT_URI     = process.env.OAUTH2_REDIRECT_URI;
const CLIENT_ID        = process.env.OAUTH2_CLIENT_ID;
const CLIENT_SECRET    = process.env.OAUTH2_CLIENT_SECRET;

// In-memory PKCE state store (use Redis in production)
const pkceStore = new Map();

/**
 * GET /auth/authorize
 * Builds the authorization URL with PKCE and redirects the user to the bank.
 */
router.get('/authorize', async (req, res, next) => {
  try {
    const { scope = 'openid payments fundsconfirmation', state } = req.query;

    // Generate PKCE code_verifier and code_challenge
    const codeVerifier  = base64url(crypto.randomBytes(32));
    const codeChallenge = base64url(crypto.createHash('sha256').update(codeVerifier).digest());
    const oauthState    = state || crypto.randomBytes(16).toString('hex');

    pkceStore.set(oauthState, { codeVerifier, createdAt: Date.now() });
    // Expire after 10 minutes
    setTimeout(() => pkceStore.delete(oauthState), 10 * 60 * 1000);

    const params = new URLSearchParams({
      response_type:          'code',
      client_id:              CLIENT_ID,
      redirect_uri:           REDIRECT_URI,
      scope,
      state:                  oauthState,
      code_challenge:         codeChallenge,
      code_challenge_method:  'S256',
    });

    logger.info('OAuth2 authorization initiated', { state: oauthState, scope });
    res.redirect(`${BANK_AUTH_URL}?${params.toString()}`);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /auth/callback
 * Handles the redirect from the bank after user consent + SCA.
 * Exchanges auth code for tokens.
 */
router.get('/callback', async (req, res, next) => {
  try {
    const { code, state, error, error_description } = req.query;

    if (error) {
      logger.warn('OAuth2 callback error', { error, error_description });
      return res.status(400).json({ error, error_description });
    }

    const pkce = pkceStore.get(state);
    if (!pkce) {
      logger.warn('Invalid or expired OAuth2 state', { state });
      return res.status(400).json({ error: 'invalid_state', message: 'OAuth2 state mismatch or expired' });
    }
    pkceStore.delete(state);

    // Exchange code for tokens at the bank
    const tokenResponse = await axios.post(BANK_TOKEN_URL, new URLSearchParams({
      grant_type:    'authorization_code',
      code,
      redirect_uri:  REDIRECT_URI,
      client_id:     CLIENT_ID,
      client_secret: CLIENT_SECRET,
      code_verifier: pkce.codeVerifier,
    }), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });

    const { access_token, refresh_token, expires_in, token_type } = tokenResponse.data;

    // Persist consent + token metadata (never store raw tokens in DB for PCI compliance)
    const tokenHash = crypto.createHash('sha256').update(access_token).digest('hex');
    await db.query(
      `INSERT INTO oauth_consents (state, token_hash, scope, expires_at, created_at)
       VALUES ($1, $2, $3, NOW() + INTERVAL '${expires_in} seconds', NOW())
       ON CONFLICT (state) DO UPDATE SET token_hash = EXCLUDED.token_hash, updated_at = NOW()`,
      [state, tokenHash, req.query.scope || 'payments']
    );

    // Issue an internal JWT wrapping the bank token reference
    const internalToken = jwt.sign({ sub: tokenHash, scope: 'payments', type: 'access' });
    const internalRefresh = jwt.sign({ sub: tokenHash, type: 'refresh' }, process.env.REFRESH_TOKEN_EXPIRY || '7d');

    logger.info('OAuth2 tokens issued', { state, expiresIn: expires_in });

    res.json({
      access_token:  internalToken,
      refresh_token: internalRefresh,
      token_type:    'Bearer',
      expires_in,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /auth/revoke
 * Revokes a consent / access token.
 */
router.post('/revoke', requireAuth, async (req, res, next) => {
  try {
    const tokenHash = req.auth.sub;
    await db.query(`UPDATE oauth_consents SET revoked_at = NOW() WHERE token_hash = $1`, [tokenHash]);
    await db.auditLog({ actor: req.auth.sub, action: 'TOKEN_REVOKED', resourceType: 'consent', resourceId: tokenHash, result: '200 OK', ip: req.ip });
    logger.info('Token revoked', { tokenHash });
    res.json({ revoked: true });
  } catch (err) {
    next(err);
  }
});

// ─── Helpers ────────────────────────────────────────────────────────────────

function base64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token  = header.replace(/^Bearer\s+/, '');
  if (!token) return res.status(401).json({ error: 'missing_token' });
  try {
    req.auth = jwt.verify(token);
    next();
  } catch (err) {
    res.status(401).json({ error: 'invalid_token', message: err.message });
  }
}

module.exports = router;
