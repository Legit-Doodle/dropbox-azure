import express from 'express';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { config, validateConfig } from './config.js';
import { saveFile, getFile, listFilesByOwner, cosmosReady } from './db.js';
import { uploadSasUrl, blobExists, ensureContainer, blobReady } from './blob.js';
import { issueToken, requireAuth } from './auth.js';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '256kb' }));   // metadata only — bytes never hit this server

app.get('/health', (_req, res) =>
  res.json({ ok: true, cosmos: cosmosReady(), storage: blobReady() }));

// Dev-only: mint a token for a user id without a real login. Teaching aid.
app.post('/dev/token', (req, res) => {
  if (!config.enableDevToken) return res.status(404).json({ error: 'not_found' });
  const { sub } = req.body ?? {};
  if (!sub) return res.status(400).json({ error: 'sub required' });
  res.json({ token: issueToken(sub) });
});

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
  if (file.uploadedBy !== req.user.sub) return res.status(403).json({ error: 'forbidden' });

  if (req.body?.status === 'uploaded') {
    const exists = await blobExists(file.id);
    if (!exists) return res.status(409).json({ error: 'blob_not_uploaded_yet' });
    file.status = 'uploaded';
    file.updatedAt = new Date().toISOString();
    await saveFile(file);
  }
  res.json(file);
});

// GET /files -> my files (Phase 1: list metadata)
app.get('/files', requireAuth(), async (req, res) => {
  res.json({ files: await listFilesByOwner(req.user.sub) });
});

// GET /files/:id -> metadata (Phase 2 will add a SAS download URL here)
app.get('/files/:id', requireAuth(), async (req, res) => {
  const file = await getFile(req.params.id);
  if (!file) return res.status(404).json({ error: 'file_not_found' });
  if (file.uploadedBy !== req.user.sub) return res.status(403).json({ error: 'forbidden' });
  res.json({ file });
});

const server = createServer(app);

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
