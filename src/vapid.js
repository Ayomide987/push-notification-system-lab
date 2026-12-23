'use strict';
/**
 * VAPID (RFC 8292) key generation + JWT signing, Node built-ins only.
 *
 * What is real here:
 *  - EC P-256 keypair generation via node:crypto
 *  - applicationServerKey encoding (65-byte uncompressed point, base64url)
 *  - ES256 JWT creation and verification (aud / exp / sub claims)
 *
 * What is NOT implemented (production step, see README):
 *  - aes128gcm payload encryption (RFC 8291) for real push services.
 *    This lab delivers through a labelled mock transport, so no payload
 *    ever leaves the machine unencrypted.
 */
const crypto = require('node:crypto');

function base64url(buf) {
  return Buffer.from(buf).toString('base64url');
}
function base64urlDecode(str) {
  return Buffer.from(str, 'base64url');
}

/** Generate a VAPID keypair. Returns PEM keys, JWKs and the browser-ready public key. */
function generateVapidKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const publicJwk = publicKey.export({ format: 'jwk' });
  const privateJwk = privateKey.export({ format: 'jwk' });
  // applicationServerKey = 0x04 || X (32 bytes) || Y (32 bytes), base64url.
  const x = base64urlDecode(publicJwk.x);
  const y = base64urlDecode(publicJwk.y);
  if (x.length !== 32 || y.length !== 32) throw new Error('unexpected EC point length');
  const applicationServerKey = base64url(Buffer.concat([Buffer.from([0x04]), x, y]));
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicJwk,
    privateJwk,
    applicationServerKey,
  };
}

/**
 * Create a VAPID JWT for a push-service audience.
 * @param {{audience:string, subject:string, privateKeyPem:string, expiresInSeconds?:number, now?:number}} opts
 *   audience: origin of the push service, e.g. https://fcm.googleapis.com
 *   subject:  mailto: or https: contact URI for the sender (RFC 8292 §2.1)
 */
function createVapidJwt({ audience, subject, privateKeyPem, expiresInSeconds = 12 * 3600, now = Date.now() }) {
  if (!/^https:\/\/[^/]+$/.test(audience || '')) throw new Error('audience must be an https origin');
  if (!/^(mailto:|https:\/\/)/.test(subject || '')) throw new Error('subject must be a mailto: or https: URI');
  if (expiresInSeconds <= 0 || expiresInSeconds > 24 * 3600) {
    throw new Error('VAPID JWT expiry must be within 24 hours (RFC 8292)');
  }
  const header = { typ: 'JWT', alg: 'ES256' };
  const claims = { aud: audience, exp: Math.floor(now / 1000) + expiresInSeconds, sub: subject };
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
  const signature = crypto.sign('sha256', Buffer.from(signingInput), {
    key: privateKeyPem,
    dsaEncoding: 'ieee-p1363', // raw r||s, as JWS requires — not DER
  });
  return `${signingInput}.${base64url(signature)}`;
}

/** Verify a VAPID JWT against a public key (PEM or JWK). Returns {valid, header, claims, error?}. */
function verifyVapidJwt(token, publicKey, now = Date.now()) {
  try {
    const parts = String(token).split('.');
    if (parts.length !== 3) return { valid: false, error: 'JWT must have 3 parts' };
    const header = JSON.parse(base64urlDecode(parts[0]).toString('utf8'));
    const claims = JSON.parse(base64urlDecode(parts[1]).toString('utf8'));
    if (header.alg !== 'ES256') return { valid: false, header, claims, error: 'alg must be ES256' };
    const keyObject = typeof publicKey === 'string'
      ? crypto.createPublicKey(publicKey)
      : crypto.createPublicKey({ key: publicKey, format: 'jwk' });
    const ok = crypto.verify(
      'sha256',
      Buffer.from(`${parts[0]}.${parts[1]}`),
      { key: keyObject, dsaEncoding: 'ieee-p1363' },
      base64urlDecode(parts[2]),
    );
    if (!ok) return { valid: false, header, claims, error: 'signature mismatch' };
    if (claims.exp * 1000 <= now) return { valid: false, header, claims, error: 'token expired' };
    return { valid: true, header, claims };
  } catch (err) {
    return { valid: false, error: err.message };
  }
}

/** Authorization header value a real sender would send to a push service. */
function vapidAuthorizationHeader(jwt, applicationServerKey) {
  return `vapid t=${jwt}, k=${applicationServerKey}`;
}

module.exports = { generateVapidKeys, createVapidJwt, verifyVapidJwt, vapidAuthorizationHeader, base64url, base64urlDecode };
