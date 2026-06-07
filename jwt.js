// shared/lib/jwt.js
'use strict';

const fs = require('fs');
const crypto = require('crypto');

let privateKey, publicKey;

function loadKeys() {
  if (!privateKey) {
    const privPath = process.env.JWT_PRIVATE_KEY_PATH;
    const pubPath  = process.env.JWT_PUBLIC_KEY_PATH;
    if (privPath && fs.existsSync(privPath)) privateKey = fs.readFileSync(privPath, 'utf8');
    if (pubPath  && fs.existsSync(pubPath))  publicKey  = fs.readFileSync(pubPath,  'utf8');
  }
}

function base64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

function sign(payload, expiresIn = process.env.JWT_EXPIRY || '90s') {
  loadKeys();
  const header = { alg: 'RS256', typ: 'JWT' };
  const now = Math.floor(Date.now() / 1000);
  const exp = now + parseDuration(expiresIn);
  const body = { ...payload, iat: now, exp, jti: crypto.randomUUID() };
  const data = `${base64url(Buffer.from(JSON.stringify(header)))}.${base64url(Buffer.from(JSON.stringify(body)))}`;
  const sig = crypto.createSign('RSA-SHA256').update(data).sign(privateKey);
  return `${data}.${base64url(sig)}`;
}

function verify(token) {
  loadKeys();
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('Invalid token format');
  const data = `${parts[0]}.${parts[1]}`;
  const sig = Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const ok = crypto.createVerify('RSA-SHA256').update(data).verify(publicKey, sig);
  if (!ok) throw new Error('Invalid token signature');
  const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString());
  if (payload.exp < Math.floor(Date.now() / 1000)) throw new Error('Token expired');
  return payload;
}

function parseDuration(d) {
  const match = d.match(/^(\d+)(s|m|h|d)$/);
  if (!match) return 90;
  const v = parseInt(match[1], 10);
  return { s: v, m: v * 60, h: v * 3600, d: v * 86400 }[match[2]];
}

module.exports = { sign, verify };
