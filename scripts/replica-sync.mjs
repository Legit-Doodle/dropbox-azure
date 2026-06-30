// Phase 8 proof — cross-replica sync via Redis pub/sub.
// Simulates two Container Apps replicas (two server processes sharing one Redis + DB):
// bob's WebSocket connects to replica A, alice's change is made through replica B, and we
// assert bob STILL receives the real-time push. Without the Redis bus this would be lost.
// Usage: node scripts/replica-sync.mjs <BASE_A> <BASE_B>
import WebSocket from 'ws';

const A = process.argv[2] || 'http://localhost:3001';   // replica holding bob's socket
const B = process.argv[3] || 'http://localhost:3002';   // replica that processes the change
const wsA = A.replace(/^http/, 'ws');

const pass = (m) => console.log(`  \x1b[32mPASS\x1b[0m ${m}`);
const fail = (m) => { console.error(`  \x1b[31mFAIL\x1b[0m ${m}`); process.exit(1); };
const json = (r) => r.json();
const bearer = (t) => 'Bearer ' + t;
const hdr = (t) => ({ authorization: bearer(t), 'content-type': 'application/json' });
const token = async (base, sub) =>
  (await json(await fetch(`${base}/dev/token`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sub }),
  }))).token;

console.log('▶ Phase 8 — cross-replica sync (Redis pub/sub)');

// Tokens are signed with the shared AUTH_SECRET, so a token works on either replica.
const bob = await token(A, 'bob');
const alice = await token(B, 'alice');

// 1) bob opens his WebSocket on replica A.
let targetId = null;
const ws = new WebSocket(`${wsA}/sync?token=${bob}`);
const pushed = new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timed out — cross-replica push not received')), 8000);
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.type === 'connected') return;
    if (targetId && m.fileId === targetId) { clearTimeout(t); resolve(m); }
  });
  ws.on('error', reject);
});
await new Promise((r) => ws.on('open', r));
pass('bob connected his WebSocket to replica A');

// 2) alice uploads + shares with bob THROUGH replica B (a different process).
const size = 14;
const init = await json(await fetch(`${B}/files`, {
  method: 'POST', headers: hdr(alice), body: JSON.stringify({ name: 'cross.txt', size }),
}));
targetId = init.file.id;
await fetch(init.uploadUrl, { method: 'PUT', headers: { 'x-ms-blob-type': 'BlockBlob' }, body: 'cross-replica!' });
await fetch(`${B}/files/${targetId}`, { method: 'PATCH', headers: hdr(alice), body: JSON.stringify({ status: 'uploaded' }) });
await fetch(`${B}/files/${targetId}/share`, { method: 'POST', headers: hdr(alice), body: JSON.stringify({ users: ['bob'] }) });
pass('alice uploaded + shared via replica B');

// 3) The push must arrive on replica A — proving Redis fanned it across processes.
const ev = await pushed;
ws.close();
pass(`bob received the change on replica A across the bus: ${ev.type} ${ev.fileId}`);
console.log('\u2705 Phase 8 cross-replica sync proof passed');
process.exit(0);
