// Centralized config. Reads from environment; in local dev it also loads a .env file.
// In Azure we inject env vars directly (no .env file), so the load is best-effort.
try { process.loadEnvFile('.env'); } catch { /* no .env (e.g. in a container) — fine */ }

const DEFAULT_AUTH_SECRET = 'dev-only-insecure-secret-change-me';

export const config = {
  port: Number(process.env.PORT) || 3000,
  nodeEnv: process.env.NODE_ENV || 'development',
  isProd: process.env.NODE_ENV === 'production',

  // Cosmos DB (Phase 1) — durable FileMetadata + (Phase 3) shares/ACL.
  // This is the metadata store; the raw file bytes live in Blob Storage, never here.
  cosmos: {
    endpoint: process.env.COSMOS_ENDPOINT || '',
    key: process.env.COSMOS_KEY || '',
    database: process.env.COSMOS_DB || 'dropbox',
  },

  // Azure Blob Storage (Phase 1) — the "S3" of this build. Holds the actual file bytes.
  // The app server NEVER streams bytes; clients up/download directly via SAS URLs.
  storage: {
    account: process.env.STORAGE_ACCOUNT || '',
    key: process.env.STORAGE_KEY || '',
    container: process.env.STORAGE_CONTAINER || 'files',
  },

  // SAS lifetimes (Phase 7 security). Reads are short — a leaked download link (a SAS is a
  // bearer token) dies fast. Writes are longer so large/resumable uploads can finish.
  sasReadTtlMinutes: Number(process.env.SAS_READ_TTL_MINUTES) || 5,
  sasWriteTtlMinutes: Number(process.env.SAS_WRITE_TTL_MINUTES) || 60,

  // Secret used to sign auth tokens. In Azure this is injected as a secret.
  authSecret: process.env.AUTH_SECRET || DEFAULT_AUTH_SECRET,

  // Redis (Phase 4/8) — cross-replica pub/sub for sync change notifications.
  redisUrl: process.env.REDIS_URL || '',

  // The /dev/token endpoint mints tokens without a real login — a teaching aid, and a
  // security hole in production. OFF by default in production; opt in with ENABLE_DEV_TOKEN=1.
  enableDevToken: process.env.ENABLE_DEV_TOKEN === '1' || process.env.NODE_ENV !== 'production',
};

// Fail fast on misconfiguration. In production a missing dependency or the default auth
// secret is fatal; in dev we only warn so the single-machine flow still runs.
export function validateConfig() {
  const problems = [];
  if (!config.cosmos.endpoint || !config.cosmos.key) problems.push('COSMOS_ENDPOINT/COSMOS_KEY not set');
  if (!config.storage.account || !config.storage.key) problems.push('STORAGE_ACCOUNT/STORAGE_KEY not set');
  if (config.isProd && config.authSecret === DEFAULT_AUTH_SECRET) {
    problems.push('AUTH_SECRET is still the insecure default — set a real secret in production');
  }
  return problems;
}
