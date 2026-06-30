import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';

// Minimal, REAL stateless auth — the same shape as a JWT: base64url(payload).hmac.
// The point isn't crypto sophistication; it's the design rule the Dropbox article insists
// on: the user's identity (uploadedBy / who-can-download) must come from a SIGNED token the
// client cannot forge, NEVER from the request body. We sign with a server-only secret.

const secret = config.authSecret;

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function sign(data) {
  return createHmac('sha256', secret).update(data).digest('base64url');
}

// Issue a token for a given user id.
export function issueToken(sub) {
  const payload = b64url(JSON.stringify({ sub, iat: Date.now() }));
  return `${payload}.${sign(payload)}`;
}

// Verify + decode. Returns { sub } or null if tampered/invalid.
export function verifyToken(token) {
  if (!token || !token.includes('.')) return null;
  const [payload, mac] = token.split('.');
  const expected = sign(payload);
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;   // constant-time
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString());
  } catch {
    return null;
  }
}

// Express middleware: require a valid Bearer token. Attaches { sub } to req.user.
// This is where "trust the token, not the body" lives.
export function requireAuth() {
  return (req, res, next) => {
    const hdr = req.get('authorization') || '';
    const token = hdr.startsWith('Bearer ') ? hdr.slice(7) : '';
    const claims = verifyToken(token);
    if (!claims) return res.status(401).json({ error: 'unauthorized' });
    req.user = claims;
    next();
  };
}
