import {
  BlobServiceClient,
  StorageSharedKeyCredential,
  generateBlobSASQueryParameters,
  BlobSASPermissions,
  SASProtocol,
} from '@azure/storage-blob';
import { config } from './config.js';

// Azure Blob Storage = the "S3" of this build. The big idea of the Dropbox design:
// the app server is a CONTROL PLANE only. It never receives or streams file bytes.
// Instead it hands the client a short-lived, cryptographically-signed URL (a SAS — the
// Azure equivalent of an S3 pre-signed URL) and the client talks to Blob Storage DIRECTLY.
// Generating a SAS is a purely LOCAL operation: we sign with the account key, no network
// call to Azure. That keeps the server cheap, stateless, and out of the data path.

let service = null;

export function blobReady() {
  return Boolean(config.storage.account && config.storage.key);
}

function cred() {
  return new StorageSharedKeyCredential(config.storage.account, config.storage.key);
}

function svc() {
  if (service) return service;
  if (!blobReady()) throw new Error('Blob storage not configured (STORAGE_ACCOUNT/KEY)');
  const url = `https://${config.storage.account}.blob.core.windows.net`;
  service = new BlobServiceClient(url, cred());
  return service;
}

// Create the container once (private — no anonymous access; every read needs a SAS).
export async function ensureContainer() {
  const c = svc().getContainerClient(config.storage.container);
  await c.createIfNotExists();   // defaults to private access
  return c;
}

// Core SAS generator. `perms` is a string like 'cw' (create+write) or 'r' (read).
// The signature embeds the blob name, permissions, an expiry, AND the protocol — so the
// URL is useless after its TTL, can't be repurposed for another blob/verb, and (Phase 7)
// only works over HTTPS. Read URLs get a short TTL to limit the blast radius of a leaked
// link (a SAS is a bearer token); write URLs get longer so big uploads have time to finish.
function sasUrl(blobName, perms, ttlMinutes) {
  const startsOn = new Date(Date.now() - 60 * 1000);                 // 1-min clock-skew grace
  const expiresOn = new Date(Date.now() + (ttlMinutes ?? config.sasReadTtlMinutes) * 60 * 1000);
  const sas = generateBlobSASQueryParameters({
    containerName: config.storage.container,
    blobName,
    permissions: BlobSASPermissions.parse(perms),
    protocol: SASProtocol.Https,                                     // HTTPS-only (in transit)
    startsOn,
    expiresOn,
  }, cred()).toString();
  const base = `https://${config.storage.account}.blob.core.windows.net`;
  // Encode each path segment but keep '/' so virtual-directory blob names (e.g. the
  // content-addressed "chunk/<fp>" used in Phase 6) resolve to the same name we signed.
  const encodedName = blobName.split('/').map(encodeURIComponent).join('/');
  return `${base}/${config.storage.container}/${encodedName}?${sas}`;
}

// Phase 6: content-addressed chunk blob name. Each chunk is stored once, keyed by the
// SHA-256 of its RAW bytes, so identical chunks (across files AND versions) dedup. The
// ".gz" suffix keeps a compressed copy distinct from a raw one of the same content.
export function chunkBlobName(fingerprint, compressed) {
  return `chunk/${fingerprint}${compressed ? '.gz' : ''}`;
}

// Upload URL: create + write only. The client PUTs the bytes straight to this URL.
// Longer (write) TTL so large/resumable uploads have time to finish.
export function uploadSasUrl(blobName) {
  return sasUrl(blobName, 'cw', config.sasWriteTtlMinutes);
}

// Download URL: read only (used in Phase 2). Short (read) TTL — a leaked link dies fast.
export function downloadSasUrl(blobName) {
  return sasUrl(blobName, 'r', config.sasReadTtlMinutes);
}

// Does the blob actually exist? Used by PATCH /files/:id to confirm the client really
// finished the direct-to-Blob upload before we flip metadata status to "uploaded".
// NB: a blob with only *uncommitted* blocks does NOT "exist" yet — exists() is true only
// after Put Block List commits — which is exactly what we want for large-file dedup.
export async function blobExists(blobName) {
  const c = svc().getContainerClient(config.storage.container);
  return c.getBlockBlobClient(blobName).exists();
}

// ── Phase 5: large files via Block Blobs (Azure's S3-Multipart-Upload equivalent) ──
// Flow: client stages each chunk with Put Block (write SAS, below) → server verifies with
// Get Block List → server assembles with Put Block List. The blob is content-addressed by
// the file's fingerprint, so identical content lands on one blob (free dedup).

// Write SAS for staging blocks. The client appends &comp=block&blockid=<id> to this URL
// for each Put Block (comp/blockid are NOT part of the SAS signature, so this is allowed),
// then calls /complete which assembles server-side.
export function blockUploadSasUrl(blobName) {
  return sasUrl(blobName, 'cw', config.sasWriteTtlMinutes);
}

function blockBlob(blobName) {
  return svc().getContainerClient(config.storage.container).getBlockBlobClient(blobName);
}

// Which blockIds has the client successfully staged (uncommitted) on this blob? This is
// Azure's answer to S3 ListParts — the server-side source of truth for resuming an upload.
export async function getUncommittedBlockIds(blobName) {
  try {
    const list = await blockBlob(blobName).getBlockList('uncommitted');
    return new Set((list.uncommittedBlocks || []).map((b) => b.name));
  } catch (err) {
    if (err.statusCode === 404 || err.code === 'BlobNotFound') return new Set();
    throw err;
  }
}

// Assemble the staged blocks, in order, into the final committed blob (Put Block List —
// Azure's CompleteMultipartUpload). After this the blob is one normal object: Phase 2's
// single-shot SAS download just works. Optionally pins the content type.
export async function commitBlocks(blobName, blockIds, contentType) {
  await blockBlob(blobName).commitBlockList(blockIds, {
    blobHTTPHeaders: contentType ? { blobContentType: contentType } : undefined,
  });
}
