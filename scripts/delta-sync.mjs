// Phase 6 proof — compression (smart) + delta sync via Content-Defined Chunking.
// Proves: (1) gzip shrinks text but is skipped for incompressible media, (2) a file uploads
// as content-addressed CDC chunks, (3) after a 1-byte edit near the FRONT, only ~1 chunk is
// re-uploaded (delta sync) — not the whole file, (4) every version reassembles byte-perfect.
// Usage: node scripts/delta-sync.mjs [BASE_URL]
import { createHash, randomBytes } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { cdcChunks, shouldCompress } from '../cdc.js';

const BASE = process.argv[2] || 'http://localhost:3000';
const AVG_BITS = 16;                    // ~64KB average chunks (small, for a vivid delta demo)

const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const pass = (m) => console.log(`  \x1b[32mPASS\x1b[0m ${m}`);
const fail = (m) => { console.error(`  \x1b[31mFAIL\x1b[0m ${m}`); process.exit(1); };
const json = (r) => r.json();
const bearer = (t) => 'Bearer ' + t;
const hdr = (t) => ({ authorization: bearer(t), 'content-type': 'application/json' });

const token = async (sub) =>
  (await json(await fetch(`${BASE}/dev/token`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sub }),
  }))).token;

const alice = await token('alice');
const runId = randomBytes(8).toString('hex');   // unique per run → chunks don't dedup across runs

// ~2MB of compressible-but-distinct text. The per-run runId on every line makes all chunks
// fresh each run (so v1 really uploads); the incrementing counter keeps chunks distinct.
function makeText(n) {
  const parts = [];
  for (let i = 0; parts.join('').length < n; i++) {
    parts.push(`line ${String(i).padStart(7, '0')} ${runId}: the quick brown fox jumps over the lazy dog\n`);
  }
  return Buffer.from(parts.join('').slice(0, n));
}

// Upload a buffer as a CDC-chunked manifest version; returns { file, totalChunks, uploaded }.
async function uploadVersion(buf, mime, fileId) {
  const compress = shouldCompress(mime, buf.length);
  const chunks = cdcChunks(buf, { avgBits: AVG_BITS });
  const fingerprints = chunks.map((c) => c.fingerprint);

  // Ask the server which chunks it's missing — the heart of delta sync.
  const probe = await json(await fetch(`${BASE}/chunks/probe`, {
    method: 'POST', headers: hdr(alice),
    body: JSON.stringify({ compressed: compress, fingerprints }),
  }));

  // Upload ONLY the missing chunks, directly to Blob, each compressed if policy says so.
  const seen = new Set();
  for (const c of chunks) {
    if (!probe.missing.includes(c.fingerprint) || seen.has(c.fingerprint)) continue;
    seen.add(c.fingerprint);
    const body = compress ? gzipSync(c.bytes) : c.bytes;
    const put = await fetch(probe.upload[c.fingerprint], {
      method: 'PUT', headers: { 'x-ms-blob-type': 'BlockBlob' }, body,
    });
    if (put.status !== 201) fail(`chunk PUT -> HTTP ${put.status}`);
  }

  const file = await json(await fetch(`${BASE}/files/commit-manifest`, {
    method: 'POST', headers: hdr(alice),
    body: JSON.stringify({
      fileId, name: 'doc.txt', size: buf.length, mimeType: mime,
      fingerprint: sha256(buf), compressed: compress,
      chunks: chunks.map((c) => ({ fingerprint: c.fingerprint, size: c.size })),
    }),
  }));
  return { file, totalChunks: chunks.length, uniqueChunks: new Set(fingerprints).size, uploaded: seen.size, compress };
}

// Download a manifest file chunk-by-chunk, decompress, and verify the full fingerprint.
async function downloadVerify(fileId, expectFp, expectLen) {
  const m = await json(await fetch(`${BASE}/files/${fileId}/manifest`, { headers: hdr(alice) }));
  const parts = [];
  for (const c of m.chunks) {
    let b = Buffer.from(await (await fetch(c.url)).arrayBuffer());
    if (m.compressed) b = gunzipSync(b);
    parts.push(b);
  }
  const full = Buffer.concat(parts);
  return full.length === expectLen && sha256(full) === expectFp;
}

console.log('▶ Phase 6 — compression + delta sync (CDC)');

// 1) Smart compression policy.
const text = makeText(2 * 1024 * 1024);
const ratio = gzipSync(text).length / text.length;
(shouldCompress('text/plain', text.length) && ratio < 0.9)
  ? pass(`text/plain compresses to ${(ratio * 100).toFixed(1)}% — worth it`)
  : fail('expected text to be compressible');
const png = randomBytes(512 * 1024);
!shouldCompress('image/png', png.length)
  ? pass('image/png skipped (already compressed) — no wasted CPU')
  : fail('should have skipped png');

// 2) v1 — fresh upload: every unique chunk is missing.
const v1 = await uploadVersion(text, 'text/plain');
v1.uploaded === v1.uniqueChunks
  ? pass(`v1 uploaded all ${v1.uploaded} chunks (${v1.totalChunks} total, compressed=${v1.compress})`)
  : fail(`v1 expected ${v1.uniqueChunks} uploads, got ${v1.uploaded}`);
(await downloadVerify(v1.file.id, sha256(text), text.length))
  ? pass('v1 reassembles byte-perfect') : fail('v1 integrity');

// 3) v2 — insert ONE byte near the front, re-upload the SAME file.
const edited = Buffer.concat([text.subarray(0, 100), Buffer.from('!'), text.subarray(100)]);
const v2 = await uploadVersion(edited, 'text/plain', v1.file.id);
v2.file.version === 2 ? pass('v2 stored as version 2') : fail(`expected version 2, got ${v2.file.version}`);

// The headline: a 1-byte edit re-uploaded only a tiny fraction of chunks.
(v2.uploaded <= 3 && v2.totalChunks >= 8)
  ? pass(`DELTA SYNC: 1-byte edit re-uploaded only ${v2.uploaded}/${v2.totalChunks} chunks`)
  : fail(`delta sync ineffective: re-uploaded ${v2.uploaded}/${v2.totalChunks}`);
(await downloadVerify(v2.file.id, sha256(edited), edited.length))
  ? pass('v2 reassembles byte-perfect') : fail('v2 integrity');

console.log('\u2705 Phase 6 compression + delta-sync proof passed');
process.exit(0);
