// Phase 5 proof — large-file chunked + resumable + deduplicated upload via Block Blobs.
// Proves: (1) client chunks + SHA-256 fingerprints, (2) Put Block straight to Blob via SAS,
// (3) an interrupted upload RESUMES only the missing blocks, (4) Put Block List assembles,
// (5) the downloaded bytes match, (6) re-uploading identical content DEDUPS (zero bytes).
// Usage: node scripts/chunk-upload.mjs [BASE_URL]
import { createHash, randomBytes } from 'node:crypto';

const BASE = process.argv[2] || 'http://localhost:3000';
const CHUNK = 8 * 1024 * 1024;          // 8 MB (the Phase 5 choice)
const SIZE = 20 * 1024 * 1024;          // 20 MB -> 3 chunks (8 + 8 + 4)

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const pass = (m) => console.log(`  \x1b[32mPASS\x1b[0m ${m}`);
const fail = (m) => { console.error(`  \x1b[31mFAIL\x1b[0m ${m}`); process.exit(1); };
const json = (r) => r.json();
const bearer = (t) => 'Bearer ' + t;    // built at runtime (keeps the token out of source)
const hdr = (t) => ({ authorization: bearer(t), 'content-type': 'application/json' });

const token = async (sub) =>
  (await json(await fetch(`${BASE}/dev/token`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sub }),
  }))).token;

// Build deterministic-per-run content (unique nonce so reruns don't collide on dedup).
const nonce = randomBytes(16);
const data = Buffer.allocUnsafe(SIZE);
for (let i = 0; i < SIZE; i += 16) nonce.copy(data, i, 0, Math.min(16, SIZE - i));

// Client-side chunking + fingerprints (the work that MUST happen on the client).
const chunks = [];
for (let off = 0; off < SIZE; off += CHUNK) {
  const bytes = data.subarray(off, Math.min(off + CHUNK, SIZE));
  chunks.push({ bytes, size: bytes.length, fingerprint: sha256(bytes) });
}
const fingerprint = sha256(data);
const manifest = chunks.map((c) => ({ fingerprint: c.fingerprint, size: c.size }));

const alice = await token('alice');

async function initiate(name) {
  return json(await fetch(`${BASE}/files/initiate`, {
    method: 'POST', headers: hdr(alice),
    body: JSON.stringify({ name, size: SIZE, mimeType: 'application/octet-stream', fingerprint, chunks: manifest }),
  }));
}

// Stage one block DIRECTLY to Blob via the SAS url, then PATCH its status to the backend.
async function uploadBlock(fileId, uploadUrl, block) {
  const idx = Number(block.chunkId.slice(1));
  const url = `${uploadUrl}&comp=block&blockid=${encodeURIComponent(block.blockId)}`;
  const put = await fetch(url, { method: 'PUT', body: chunks[idx].bytes });
  if (put.status !== 201) fail(`Put Block ${block.chunkId} -> HTTP ${put.status}`);
  return json(await fetch(`${BASE}/files/${fileId}/chunks`, {
    method: 'PATCH', headers: hdr(alice), body: JSON.stringify({ chunkId: block.chunkId }),
  }));
}

console.log('▶ Phase 5 — large-file chunked upload');
console.log(`  file: ${SIZE / 1024 / 1024} MB -> ${chunks.length} chunks @ ${CHUNK / 1024 / 1024} MB`);

// 1) Fresh initiate — expect all chunks missing.
const init = await initiate('bigfile.bin');
if (init.dedup) fail('unexpected dedup on a fresh fingerprint');
init.blocks.length === chunks.length
  ? pass(`initiate -> ${init.blocks.length} blocks to upload`)
  : fail(`expected ${chunks.length} missing, got ${init.blocks.length}`);

// 2) Simulate an INTERRUPTION: upload only the first block, then "crash".
const prog = await uploadBlock(init.fileId, init.uploadUrl, init.blocks[0]);
pass(`uploaded 1st block then interrupted (${prog.uploaded}/${prog.total})`);

// 3) RESUME: re-initiate. The server must hand back ONLY the remaining blocks.
const resume = await initiate('bigfile.bin');
if (resume.dedup) fail('unexpected dedup mid-upload');
resume.blocks.length === chunks.length - 1
  ? pass(`resume -> ${resume.blocks.length} remaining blocks (skipped the staged one)`)
  : fail(`expected ${chunks.length - 1} remaining, got ${resume.blocks.length}`);

// 4) Upload the rest (in parallel — bandwidth permitting) and complete.
await Promise.all(resume.blocks.map((b) => uploadBlock(resume.fileId, resume.uploadUrl, b)));
pass('uploaded remaining blocks');

const done = await json(await fetch(`${BASE}/files/${resume.fileId}/complete`, {
  method: 'POST', headers: hdr(alice),
}));
done.status === 'uploaded' ? pass('Put Block List assembled -> status uploaded') : fail(`complete -> ${done.status}`);

// 5) Download the assembled blob (single SAS, no chunking) and verify integrity.
const meta = await json(await fetch(`${BASE}/files/${resume.fileId}`, { headers: hdr(alice) }));
const dl = await fetch(meta.downloadUrl);
const dlBuf = Buffer.from(await dl.arrayBuffer());
sha256(dlBuf) === fingerprint
  ? pass(`downloaded ${dlBuf.length} bytes, SHA-256 matches original`)
  : fail('integrity mismatch after assemble');

// 6) DEDUP: upload the SAME content under a new name -> instant, zero bytes.
const dedup = await initiate('copy-of-bigfile.bin');
dedup.dedup === true && dedup.blocks.length === 0
  ? pass('identical content deduped -> instant upload, 0 blocks')
  : fail(`expected dedup, got dedup=${dedup.dedup} blocks=${dedup.blocks?.length}`);

console.log('\u2705 Phase 5 chunk/resume/dedup proof passed');
process.exit(0);
