// Phase 4 sync proof: bob opens a WebSocket; alice uploads + shares a file; assert bob
// receives a real-time ChangeEvent push. Also checks the polling endpoint.
// Usage: node scripts/sync-check.mjs [BASE_URL]
import WebSocket from 'ws';

const BASE = process.argv[2] || 'http://localhost:3000';
const WS = BASE.replace(/^http/, 'ws');
const j = (r) => r.json();
const token = async (sub) =>
  (await j(await fetch(`${BASE}/dev/token`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sub }) }))).token;

const alice = await token('alice');
const bob = await token('bob');

let targetId = null;
const ws = new WebSocket(`${WS}/sync?token=${bob}`);
const pushed = new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timed out waiting for WS push')), 8000);
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.type === 'connected') return;                 // greeting
    if (targetId && m.fileId === targetId) { clearTimeout(t); resolve(m); }
  });
  ws.on('error', reject);
});
await new Promise((r) => ws.on('open', r));

// alice creates a file, uploads bytes direct to Blob, confirms, then shares with bob.
const size = 12;
const init = await j(await fetch(`${BASE}/files`, { method: 'POST',
  headers: { authorization: `Bearer ${alice}`, 'content-type': 'application/json' },
  body: JSON.stringify({ name: 'sync.txt', size }) }));
targetId = init.file.id;
await fetch(init.uploadUrl, { method: 'PUT',
  headers: { 'x-ms-blob-type': 'BlockBlob' }, body: 'hello sync!!' });
await fetch(`${BASE}/files/${targetId}`, { method: 'PATCH',
  headers: { authorization: `Bearer ${alice}`, 'content-type': 'application/json' },
  body: JSON.stringify({ status: 'uploaded' }) });
await fetch(`${BASE}/files/${targetId}/share`, { method: 'POST',
  headers: { authorization: `Bearer ${alice}`, 'content-type': 'application/json' },
  body: JSON.stringify({ users: ['bob'] }) });

const ev = await pushed;
ws.close();
console.log(`  PASS WebSocket push received: ${ev.type} ${ev.fileId}`);

// Polling safety net: bob asks "what changed since epoch?" and should see the file.
const poll = await j(await fetch(`${BASE}/files/changes?since=`,
  { headers: { authorization: `Bearer ${bob}` } }));
const found = poll.changes.some((c) => c.fileId === targetId);
if (!found) { console.error('  FAIL polling did not return the change'); process.exit(1); }
console.log(`  PASS polling /files/changes returned it (cursor ${poll.cursor})`);
process.exit(0);
