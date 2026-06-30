import { createClient } from 'redis';
import { config } from './config.js';

// Redis pub/sub — the fix for the cross-replica problem (Phase 8).
// A user's WebSocket lives on exactly ONE Container Apps replica. When a file changes,
// the request that triggered it may be served by a DIFFERENT replica. So we publish the
// ChangeEvent to a Redis channel that EVERY replica subscribes to; whichever replica holds
// the user's socket delivers it. With no REDIS_URL set, this is a no-op and the single
// process delivers to its own sockets directly (pure-local dev).

let pub = null;
let sub = null;

export function busReady() {
  return Boolean(config.redisUrl);
}

async function ensure() {
  if (pub) return;
  pub = createClient({ url: config.redisUrl });
  sub = pub.duplicate();                 // a connection in subscribe mode can't also publish
  pub.on('error', (e) => console.error('redis pub error:', e.message));
  sub.on('error', (e) => console.error('redis sub error:', e.message));
  await pub.connect();
  await sub.connect();
}

export async function publish(channel, message) {
  if (!busReady()) return;
  await ensure();
  await pub.publish(channel, message);
}

export async function subscribe(channel, handler) {
  if (!busReady()) return;
  await ensure();
  await sub.subscribe(channel, (msg) => handler(msg));
}

export async function closeBus() {
  try { await pub?.quit(); } catch { /* ignore */ }
  try { await sub?.quit(); } catch { /* ignore */ }
  pub = sub = null;
}
