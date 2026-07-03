import express from 'express';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { config, validateConfig } from './config.js';
import { saveFile, getFile, listFilesByOwner, addShare, getShare, listSharesForUser, findUploadingByFingerprint, cosmosReady } from './db.js';
import { uploadSasUrl, downloadSasUrl, blockUploadSasUrl, getUncommittedBlockIds, commitBlocks, blobExists, chunkBlobName, ensureContainer, blobReady } from './blob.js';
import { issueToken, requireAuth } from './auth.js';
import { attachSyncWS, emitChange, emitToUsers, getChanges, connectedUsers, startSyncBus } from './sync.js';
import { busReady, closeBus } from './bus.js';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '4mb' }));   // metadata + chunk manifest only — file bytes never hit this server

app.get('/health', (_req, res) =>
  res.json({ ok: true, cosmos: cosmosReady(), storage: blobReady(), bus: busReady(), wsClients: connectedUsers() }));

// Browser upload demo (webapp.html). Served by the app so the browser origin matches the
// API origin (same-origin API calls); the browser still PUTs bytes DIRECTLY to Blob via SAS
// (that cross-origin PUT needs Storage CORS to allow this app's origin — see scripts/set-cors.sh).
app.get(['/', '/app'], (_req, res) => res.sendFile(join(import.meta.dirname, 'webapp.html')));

// Dev-only: mint a token for a user id without a real login. Teaching aid.
app.post('/dev/token', (req, res) => {
  if (!config.enableDevToken) return res.status(404).json({ error: 'not_found' });
  const { sub } = req.body ?? {};
  if (!sub) return res.status(400).json({ error: 'sub required' });
  res.json({ token: issueToken(sub) });
});

// Authorization helpers.
//   isOwner — write/confirm/share decisions stay owner-only.
//   canRead — read access: the owner OR any user the file was shared with (ACL edge).
function isOwner(file, userId) {
  return file.uploadedBy === userId;
}
async function canRead(file, userId) {
  if (isOwner(file, userId)) return true;
  return Boolean(await getShare(file.id, userId));
}

// ── FR1: upload ───────────────────────────────────────────────────────────────
// POST /files { name, size, mimeType } -> { file, uploadUrl }
// The server is a CONTROL PLANE: it records metadata and hands back a SAS upload URL.
// The client then PUTs the raw bytes DIRECTLY to Blob Storage — they never touch us.
app.post('/files', requireAuth(), async (req, res) => {
  try {
    const { name, size, mimeType } = req.body ?? {};
    if (!name || typeof size !== 'number') {
      return res.status(400).json({ error: 'name (string) and size (number) are required' });
    }

    // Server owns id + identity + timestamps. uploadedBy comes from the token, not the body.
    const now = new Date().toISOString();
    const file = {
      id: randomUUID(),
      name,
      size,
      mimeType: mimeType || 'application/octet-stream',
      uploadedBy: req.user.sub,
      status: 'uploading',          // flips to 'uploaded' once the client confirms (PATCH)
      createdAt: now,
      updatedAt: now,
    };
    await saveFile(file);

    // The blob is keyed by the (unguessable) fileId. Pre-sign a short-lived write URL.
    const uploadUrl = uploadSasUrl(file.id);
    res.status(201).json({ file, uploadUrl });
  } catch (err) {
    console.error('upload init error:', err.message);
    res.status(500).json({ error: 'upload_init_failed', detail: err.message });
  }
});

// PATCH /files/:id { status: "uploaded" } -> file
// The client calls this AFTER it has finished PUTting the bytes to Blob. We verify the
// blob really exists before trusting the client and flipping status to "uploaded".
app.patch('/files/:id', requireAuth(), async (req, res) => {
  const file = await getFile(req.params.id);
  if (!file) return res.status(404).json({ error: 'file_not_found' });
  if (!isOwner(file, req.user.sub)) return res.status(403).json({ error: 'forbidden' });

  if (req.body?.status === 'uploaded') {
    const exists = await blobExists(file.id);
    if (!exists) return res.status(409).json({ error: 'blob_not_uploaded_yet' });
    const wasUploaded = file.status === 'uploaded';
    file.status = 'uploaded';
    file.updatedAt = new Date().toISOString();
    await saveFile(file);
    // Tell every device that can see this file to sync it (instant push half of FR4).
    await emitChange(file, wasUploaded ? 'updated' : 'created');
  }
  res.json(file);
});

// GET /files -> my files (Phase 1: list metadata)
app.get('/files', requireAuth(), async (req, res) => {
  res.json({ files: await listFilesByOwner(req.user.sub) });
});

// ── DD1: large files — chunked, resumable upload via Block Blobs ───────────────
// Azure Block Blobs are the equivalent of S3 Multipart Upload:
//   client Put Block (stage) → server Get Block List (verify) → server Put Block List (assemble).
// The blob is content-addressed by the file's full SHA-256 fingerprint, so identical
// content is stored once (dedup) and an interrupted upload resumes by re-staging only the
// blocks Blob doesn't already have.

function blockIdForIndex(i) {
  // Azure requires every blockId for a blob to be the SAME length before base64. Zero-pad
  // the index (supports up to 100M chunks ≈ 800TB at 8MB — comfortably past our 50GB target).
  return Buffer.from(String(i).padStart(8, '0')).toString('base64');
}

function buildChunks(manifest, allUploaded) {
  return manifest.map((c, i) => ({
    id: `c${i}`,
    blockId: blockIdForIndex(i),
    fingerprint: c.fingerprint,
    size: c.size,
    status: allUploaded ? 'uploaded' : 'not-uploaded',
  }));
}

// POST /files/initiate { name, size, mimeType, fingerprint, chunks:[{fingerprint,size}] }
//   -> dedup hit:   { fileId, dedup:true, file }
//   -> new/resume:  { fileId, uploadUrl, blocks:[{chunkId,blockId}] }  (only MISSING blocks)
app.post('/files/initiate', requireAuth(), async (req, res) => {
  try {
    const { name, size, mimeType, fingerprint, chunks } = req.body ?? {};
    if (!name || typeof size !== 'number' || !fingerprint || !Array.isArray(chunks) || !chunks.length) {
      return res.status(400).json({ error: 'name, size, fingerprint and chunks[] are required' });
    }
    const blobName = fingerprint;   // content-addressed blob → automatic dedup

    // 1) DEDUP — identical content already committed? Instant upload, zero bytes transferred.
    if (await blobExists(blobName)) {
      const now = new Date().toISOString();
      const file = {
        id: randomUUID(), name, size, mimeType: mimeType || 'application/octet-stream',
        uploadedBy: req.user.sub, fingerprint, blobName, status: 'uploaded',
        chunks: buildChunks(chunks, true), createdAt: now, updatedAt: now,
      };
      await saveFile(file);
      await emitChange(file, 'created');     // new file appears on the user's devices
      return res.status(201).json({ fileId: file.id, dedup: true, file, blocks: [] });
    }

    // 2) RESUME — an in-progress upload of this content by this user, else create fresh.
    let file = await findUploadingByFingerprint(req.user.sub, fingerprint);
    if (!file) {
      const now = new Date().toISOString();
      file = {
        id: randomUUID(), name, size, mimeType: mimeType || 'application/octet-stream',
        uploadedBy: req.user.sub, fingerprint, blobName, status: 'uploading',
        chunks: buildChunks(chunks, false), createdAt: now, updatedAt: now,
      };
    }

    // Reconcile chunk state with Blob's source of truth (survives a client/server crash).
    const staged = await getUncommittedBlockIds(blobName);
    for (const ch of file.chunks) if (staged.has(ch.blockId)) ch.status = 'uploaded';
    file.updatedAt = new Date().toISOString();
    await saveFile(file);

    const blocks = file.chunks.filter((ch) => ch.status !== 'uploaded')
      .map((ch) => ({ chunkId: ch.id, blockId: ch.blockId }));
    res.status(201).json({
      fileId: file.id, dedup: false, blobName,
      uploadUrl: blockUploadSasUrl(blobName),   // client appends &comp=block&blockid=<id>
      blocks, uploaded: file.chunks.length - blocks.length, total: file.chunks.length,
    });
  } catch (err) {
    console.error('initiate error:', err.message);
    res.status(500).json({ error: 'initiate_failed', detail: err.message });
  }
});

// PATCH /files/:id/chunks { chunkId } -> mark a chunk uploaded (after verifying with Blob).
// Mirrors the article's "PATCH chunk status, backend verifies with ListParts" step, so
// progress + resumability are tracked in metadata, not just trusted from the client.
app.patch('/files/:id/chunks', requireAuth(), async (req, res) => {
  const file = await getFile(req.params.id);
  if (!file) return res.status(404).json({ error: 'file_not_found' });
  if (!isOwner(file, req.user.sub)) return res.status(403).json({ error: 'forbidden' });

  const ch = (file.chunks || []).find((c) => c.id === req.body?.chunkId);
  if (!ch) return res.status(400).json({ error: 'unknown chunkId' });

  const staged = await getUncommittedBlockIds(file.blobName);     // Azure's ListParts
  if (!staged.has(ch.blockId)) return res.status(409).json({ error: 'block_not_staged' });
  ch.status = 'uploaded';
  file.updatedAt = new Date().toISOString();
  await saveFile(file);
  const uploaded = file.chunks.filter((c) => c.status === 'uploaded').length;
  res.json({ chunkId: ch.id, status: 'uploaded', uploaded, total: file.chunks.length });
});

// POST /files/:id/complete -> assemble staged blocks into the final blob (Put Block List).
app.post('/files/:id/complete', requireAuth(), async (req, res) => {
  const file = await getFile(req.params.id);
  if (!file) return res.status(404).json({ error: 'file_not_found' });
  if (!isOwner(file, req.user.sub)) return res.status(403).json({ error: 'forbidden' });

  // Idempotent: a retry after a successful assemble just returns the file.
  if (file.status === 'uploaded' && await blobExists(file.blobName)) return res.json(file);

  // Every block must be staged before we assemble (Azure's CompleteMultipartUpload).
  const staged = await getUncommittedBlockIds(file.blobName);
  const missing = file.chunks.filter((c) => !staged.has(c.blockId)).map((c) => c.id);
  if (missing.length) return res.status(409).json({ error: 'incomplete', missing });

  await commitBlocks(file.blobName, file.chunks.map((c) => c.blockId), file.mimeType);
  for (const c of file.chunks) c.status = 'uploaded';
  file.status = 'uploaded';
  file.updatedAt = new Date().toISOString();
  await saveFile(file);
  await emitChange(file, 'created');     // reuse Phase 4 sync push
  res.json(file);
});

// ── DD2: fast — content-addressed chunks + manifest (compression + delta sync) ────
// This is the production delta-sync model. A file VERSION is a manifest: an ordered list
// of CDC chunk fingerprints. Each chunk is stored ONCE in Blob keyed by its content hash
// (chunk/<fp>), so an edit only uploads the chunk(s) that actually changed, and identical
// chunks dedup across files AND versions.

// POST /chunks/probe { compressed, fingerprints:[...] } -> { missing:[...], upload:{fp:sasUrl} }
// The client asks "which of these chunks do you already have?" and gets write SAS URLs for
// only the missing ones — this is what makes delta sync transfer just the changed chunks.
// (Chunks are a global content-addressed store, like real Dropbox; auth is still required.)
app.post('/chunks/probe', requireAuth(), async (req, res) => {
  const { compressed = false, fingerprints } = req.body ?? {};
  if (!Array.isArray(fingerprints) || !fingerprints.length) {
    return res.status(400).json({ error: 'fingerprints[] required' });
  }
  const missing = [];
  const upload = {};
  for (const fp of new Set(fingerprints)) {
    const name = chunkBlobName(fp, compressed);
    if (!(await blobExists(name))) { missing.push(fp); upload[fp] = uploadSasUrl(name); }
  }
  res.json({ missing, upload });
});

// POST /files/commit-manifest { fileId?, name, size, mimeType, fingerprint, compressed, chunks:[{fingerprint,size}] }
// Save (a new version of) a file as a manifest, after verifying every referenced chunk is
// in Blob. Omit fileId for a new file; pass it to push a new version of an existing one.
app.post('/files/commit-manifest', requireAuth(), async (req, res) => {
  try {
    const { fileId, name, size, mimeType, fingerprint, compressed = false, chunks } = req.body ?? {};
    if (!name || typeof size !== 'number' || !fingerprint || !Array.isArray(chunks) || !chunks.length) {
      return res.status(400).json({ error: 'name, size, fingerprint and chunks[] are required' });
    }
    for (const c of chunks) {
      if (!(await blobExists(chunkBlobName(c.fingerprint, compressed)))) {
        return res.status(409).json({ error: 'missing_chunk', fingerprint: c.fingerprint });
      }
    }

    const now = new Date().toISOString();
    let file = fileId ? await getFile(fileId) : null;
    if (file) {
      if (!isOwner(file, req.user.sub)) return res.status(403).json({ error: 'forbidden' });
    } else {
      file = { id: randomUUID(), uploadedBy: req.user.sub, createdAt: now, version: 0 };
    }
    Object.assign(file, {
      name, size, mimeType: mimeType || 'application/octet-stream',
      fingerprint, storage: 'manifest', compressed: !!compressed,
      manifest: chunks.map((c) => ({ fingerprint: c.fingerprint, size: c.size })),
      status: 'uploaded', version: (file.version || 0) + 1, updatedAt: now,
    });
    delete file.blobName; delete file.chunks;     // not a single-blob file
    await saveFile(file);
    await emitChange(file, file.version > 1 ? 'updated' : 'created');
    res.status(201).json(file);
  } catch (err) {
    console.error('commit-manifest error:', err.message);
    res.status(500).json({ error: 'commit_manifest_failed', detail: err.message });
  }
});

// GET /files/:id/manifest -> { file, compressed, chunks:[{fingerprint,size,url(readSAS)}] }
// The client fetches each chunk blob directly, concatenates in order, decompresses if
// needed, and verifies against the full-file fingerprint. (Bytes never transit us.)
app.get('/files/:id/manifest', requireAuth(), async (req, res) => {
  const file = await getFile(req.params.id);
  if (!file) return res.status(404).json({ error: 'file_not_found' });
  if (!(await canRead(file, req.user.sub))) return res.status(403).json({ error: 'forbidden' });
  if (file.storage !== 'manifest' || !file.manifest) return res.status(409).json({ error: 'not_manifest_file' });
  res.json({
    file: { id: file.id, name: file.name, size: file.size, mimeType: file.mimeType, fingerprint: file.fingerprint, version: file.version },
    compressed: file.compressed,
    chunks: file.manifest.map((c) => ({
      fingerprint: c.fingerprint, size: c.size,
      url: downloadSasUrl(chunkBlobName(c.fingerprint, file.compressed)),
    })),
  });
});

// ── FR3: share ────────────────────────────────────────────────────────────────
// POST /files/:id/share { users: ["bob", ...] } -> grant read access (owner only).
// Each grant is an ACL edge in the shares container. Sharer identity is from the token.
app.post('/files/:id/share', requireAuth(), async (req, res) => {
  const file = await getFile(req.params.id);
  if (!file) return res.status(404).json({ error: 'file_not_found' });
  if (!isOwner(file, req.user.sub)) return res.status(403).json({ error: 'forbidden' });

  const users = Array.isArray(req.body?.users) ? req.body.users : [];
  if (!users.length) return res.status(400).json({ error: 'users[] required' });

  const shared = [];
  for (const u of users) {
    if (!u || u === file.uploadedBy) continue;      // skip empties / sharing with self
    await addShare(file.id, u, req.user.sub);
    shared.push(u);
  }
  // The file just "appeared" for these users — push it so their devices pull it in.
  if (shared.length) emitToUsers(file, 'created', shared);
  res.status(201).json({ fileId: file.id, sharedWith: shared });
});

// GET /files/changes?since=<ISO> -> { changes:[ChangeEvent], cursor }
// The polling safety net. Client stores `cursor` and passes it back as `since` next time,
// so even if its WebSocket dropped, it eventually reconciles every change it can see.
app.get('/files/changes', requireAuth(), async (req, res) => {
  const cursor = new Date().toISOString();   // capture BEFORE querying to avoid gaps
  const changes = await getChanges(req.user.sub, req.query.since || '');
  res.json({ changes, cursor });
});

// GET /files/shared -> files OTHER people shared with me. Single-partition query on the
// shares container, then resolve each edge to fresh file metadata (point reads).
// NOTE: must be declared BEFORE GET /files/:id so "shared" isn't captured as an :id.
app.get('/files/shared', requireAuth(), async (req, res) => {
  const edges = await listSharesForUser(req.user.sub);
  const files = [];
  for (const e of edges) {
    const f = await getFile(e.fileId);
    if (f) files.push({ ...f, sharedBy: e.sharedBy, sharedAt: e.createdAt });
  }
  res.json({ files });
});

// ── FR2: download ───────────────────────────────────────────────────────────
// GET /files/:id -> { file, downloadUrl }. The downloadUrl is a short-lived READ SAS;
// the client fetches the bytes DIRECTLY from Blob with it. Signing the URL is the
// access-control decision — only callers allowed to read the file ever get one
// (owner OR a user it was shared with, via canRead).
app.get('/files/:id', requireAuth(), async (req, res) => {
  const file = await getFile(req.params.id);
  if (!file) return res.status(404).json({ error: 'file_not_found' });
  if (!(await canRead(file, req.user.sub))) return res.status(403).json({ error: 'forbidden' });

  // Manifest files (Phase 6) are downloaded chunk-by-chunk via /files/:id/manifest.
  if (file.storage === 'manifest') {
    return res.json({ file, downloadUrl: null, manifestUrl: `/files/${file.id}/manifest` });
  }
  // Single-blob files: large-file uploads are content-addressed (blobName = fingerprint);
  // single-shot Phase-1 files use the id.
  const downloadUrl = file.status === 'uploaded' ? downloadSasUrl(file.blobName ?? file.id) : null;
  res.json({ file, downloadUrl });
});

// GET /files/:id/content -> 302 redirect to the READ SAS URL. Convenience for browsers
// and `curl -L`: the request bounces straight to Blob Storage; bytes never transit us.
app.get('/files/:id/content', requireAuth(), async (req, res) => {
  const file = await getFile(req.params.id);
  if (!file) return res.status(404).json({ error: 'file_not_found' });
  if (!(await canRead(file, req.user.sub))) return res.status(403).json({ error: 'forbidden' });
  if (file.storage === 'manifest') return res.status(409).json({ error: 'use_manifest_endpoint', manifestUrl: `/files/${file.id}/manifest` });
  if (file.status !== 'uploaded') return res.status(409).json({ error: 'not_uploaded_yet' });
  res.redirect(302, downloadSasUrl(file.blobName ?? file.id));
});

const server = createServer(app);
attachSyncWS(server);   // FR4 remote→local: WebSocket push at ws://<host>/sync?token=...

async function start() {
  const problems = validateConfig();
  if (problems.length) {
    const msg = 'config issues:\n  - ' + problems.join('\n  - ');
    if (config.isProd) { console.error(msg); process.exit(1); }   // fail fast in prod
    else console.warn(msg);
  }
  if (blobReady()) {
    try { await ensureContainer(); } catch (e) { console.warn('ensureContainer:', e.message); }
  }
  await startSyncBus();   // subscribe this replica to cross-replica sync events (if Redis set)
  server.listen(config.port, () => console.log(`dropbox-azure listening on :${config.port}`));
}

// Graceful shutdown — Container Apps sends SIGTERM on scale-in. Stop accepting connections
// and drain Redis so in-flight sync events aren't lost, with a hard-timeout backstop.
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received — shutting down`);
  const backstop = setTimeout(() => process.exit(0), 10000);
  backstop.unref();
  server.close();
  await closeBus();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

start();
