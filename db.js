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
