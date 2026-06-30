import {
  BlobServiceClient,
  StorageSharedKeyCredential,
  generateBlobSASQueryParameters,
  BlobSASPermissions,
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
// The signature embeds the blob name, the permissions, and an expiry — so the URL is
// useless after `sasTtlMinutes` and can't be repurposed for another blob or verb.
function sasUrl(blobName, perms) {
  const startsOn = new Date(Date.now() - 60 * 1000);                 // 1-min clock-skew grace
  const expiresOn = new Date(Date.now() + config.sasTtlMinutes * 60 * 1000);
  const sas = generateBlobSASQueryParameters({
    containerName: config.storage.container,
    blobName,
    permissions: BlobSASPermissions.parse(perms),
    startsOn,
    expiresOn,
  }, cred()).toString();
  const base = `https://${config.storage.account}.blob.core.windows.net`;
  return `${base}/${config.storage.container}/${encodeURIComponent(blobName)}?${sas}`;
}

// Upload URL: create + write only. The client PUTs the bytes straight to this URL.
export function uploadSasUrl(blobName) {
  return sasUrl(blobName, 'cw');
}

// Download URL: read only (used in Phase 2).
export function downloadSasUrl(blobName) {
  return sasUrl(blobName, 'r');
}

// Does the blob actually exist? Used by PATCH /files/:id to confirm the client really
// finished the direct-to-Blob upload before we flip metadata status to "uploaded".
export async function blobExists(blobName) {
  const c = svc().getContainerClient(config.storage.container);
  return c.getBlockBlobClient(blobName).exists();
}
