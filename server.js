import express from 'express';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { config, validateConfig } from './config.js';
import { saveFile, getFile, listFilesByOwner, addShare, getShare, listSharesForUser, cosmosReady } from './db.js';
import { uploadSasUrl, downloadSasUrl, blobExists, ensureContainer, blobReady } from './blob.js';
import { issueToken, requireAuth } from './auth.js';
import { attachSyncWS, emitChange, emitToUsers, getChanges, connectedUsers } from './sync.js';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '256kb' }));   // metadata only — bytes never hit this server

app.get('/health', (_req, res) =>
  res.json({ ok: true, cosmos: cosmosReady(), storage: blobReady(), wsClients: connectedUsers() }));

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

  // Only hand back a download URL once the bytes are actually there.
  const downloadUrl = file.status === 'uploaded' ? downloadSasUrl(file.id) : null;
  res.json({ file, downloadUrl });
});

// GET /files/:id/content -> 302 redirect to the READ SAS URL. Convenience for browsers
// and `curl -L`: the request bounces straight to Blob Storage; bytes never transit us.
app.get('/files/:id/content', requireAuth(), async (req, res) => {
  const file = await getFile(req.params.id);
  if (!file) return res.status(404).json({ error: 'file_not_found' });
  if (!(await canRead(file, req.user.sub))) return res.status(403).json({ error: 'forbidden' });
  if (file.status !== 'uploaded') return res.status(409).json({ error: 'not_uploaded_yet' });
  res.redirect(302, downloadSasUrl(file.id));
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
  server.listen(config.port, () => console.log(`dropbox-azure listening on :${config.port}`));
}

start();
