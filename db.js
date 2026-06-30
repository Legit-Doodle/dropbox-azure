import { CosmosClient } from '@azure/cosmos';
import { config } from './config.js';

// Lazy singleton: one Cosmos client + container handles, created on first use.
let containers = null;

export function cosmosReady() {
  return Boolean(config.cosmos.endpoint && config.cosmos.key);
}

function init() {
  if (containers) return containers;
  if (!cosmosReady()) throw new Error('Cosmos not configured (COSMOS_ENDPOINT/KEY)');
  const client = new CosmosClient({ endpoint: config.cosmos.endpoint, key: config.cosmos.key });
  const db = client.database(config.cosmos.database);
  containers = {
    files: db.container('files'),    // FileMetadata, partition key /id
    shares: db.container('shares'),  // ACL edges, partition key /sharedWith
  };
  return containers;
}

// --- FileMetadata access patterns ---

// Create/replace a FileMetadata doc. upsert keeps writes idempotent.
export async function saveFile(file) {
  const { files } = init();
  await files.items.upsert(file);
  return file;
}

// Point read by id. Partition key IS /id, so item(id, id) is the cheapest read Cosmos
// offers (single partition, single item). A downloader who only knows the fileId — even
// a user the file was shared with — can fetch it without knowing the owner.
export async function getFile(id) {
  const { files } = init();
  try {
    const { resource } = await files.item(id, id).read();
    return resource ?? null;
  } catch (err) {
    if (err.code === 404) return null;
    throw err;
  }
}

// "List my files" — the dominant Dropbox query. With /id partitioning this is a
// cross-partition query filtered by uploadedBy. Fine at learning scale; a production
// system would maintain a per-user index (materialized view / GSI) for this.
export async function listFilesByOwner(userId) {
  const { files } = init();
  const { resources } = await files.items.query({
    query: 'SELECT * FROM c WHERE c.uploadedBy = @u ORDER BY c.updatedAt DESC',
    parameters: [{ name: '@u', value: userId }],
  }).fetchAll();
  return resources;
}

// Resume lookup (Phase 5): an in-progress upload of this exact content by this user.
// The fingerprint is the file's full-content SHA-256, so re-initiating the same file
// finds the half-done record and we upload only the missing chunks.
export async function findUploadingByFingerprint(userId, fingerprint) {
  const { files } = init();
  const { resources } = await files.items.query({
    query: "SELECT * FROM c WHERE c.uploadedBy = @u AND c.fingerprint = @f AND c.status = 'uploading'",
    parameters: [{ name: '@u', value: userId }, { name: '@f', value: fingerprint }],
  }).fetchAll();
  return resources[0] ?? null;
}

// --- Share (ACL) access patterns ---
// Each share is an EDGE: file X is readable by user Y. id = "X:Y", partition = Y.
// Pure pointer (no copied metadata) so the file's name/size live in one place only.

function shareId(fileId, userId) { return `${fileId}:${userId}`; }

// Grant: idempotent upsert so re-sharing the same file with the same user is a no-op.
export async function addShare(fileId, sharedWith, sharedBy) {
  const { shares } = init();
  const edge = {
    id: shareId(fileId, sharedWith),
    fileId,
    sharedWith,
    sharedBy,
    createdAt: new Date().toISOString(),
  };
  await shares.items.upsert(edge);
  return edge;
}

// Permission check on download: point read in partition `userId`. Cheapest lookup.
export async function getShare(fileId, userId) {
  const { shares } = init();
  try {
    const { resource } = await shares.item(shareId(fileId, userId), userId).read();
    return resource ?? null;
  } catch (err) {
    if (err.code === 404) return null;
    throw err;
  }
}

// "Files shared with me": single-partition query (partition key IS sharedWith).
export async function listSharesForUser(userId) {
  const { shares } = init();
  const { resources } = await shares.items.query({
    query: 'SELECT * FROM c WHERE c.sharedWith = @u ORDER BY c.createdAt DESC',
    parameters: [{ name: '@u', value: userId }],
  }).fetchAll();
  return resources;
}

// Reverse lookup for sync push: who is this file shared with? Cross-partition on shares
// (partition key is sharedWith), but changes are far rarer than reads, so it's cheap.
export async function listShareTargets(fileId) {
  const { shares } = init();
  const { resources } = await shares.items.query({
    query: 'SELECT c.sharedWith FROM c WHERE c.fileId = @f',
    parameters: [{ name: '@f', value: fileId }],
  }).fetchAll();
  return resources.map((r) => r.sharedWith);
}

// --- Sync change feed ---
// Everything the user can SEE (owned + shared) that changed after `since` (ISO string).
// ISO-8601 strings sort chronologically, so a lexicographic '>' is a time comparison.
export async function listChangesForUser(userId, since) {
  const { files } = init();
  const sinceIso = since || '1970-01-01T00:00:00.000Z';

  const owned = (await files.items.query({
    query: 'SELECT * FROM c WHERE c.uploadedBy = @u AND c.updatedAt > @s',
    parameters: [{ name: '@u', value: userId }, { name: '@s', value: sinceIso }],
  }).fetchAll()).resources;

  // Shared-with-me: resolve each ACL edge to fresh metadata, keep the recently-changed.
  const shared = [];
  for (const e of await listSharesForUser(userId)) {
    const f = await getFile(e.fileId);
    if (f && f.updatedAt > sinceIso) shared.push(f);
  }

  // Merge (dedupe by id), oldest→newest, project to ChangeEvents.
  const byId = new Map();
  for (const f of [...owned, ...shared]) byId.set(f.id, f);
  return [...byId.values()]
    .sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : 1))
    .map((f) => ({
      fileId: f.id,
      type: f.createdAt === f.updatedAt ? 'created' : 'updated',
      ts: f.updatedAt,
      file: f,
    }));
}
