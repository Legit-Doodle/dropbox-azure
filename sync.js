import { WebSocketServer } from 'ws';
import { verifyToken } from './auth.js';
import { getFile, listShareTargets, listChangesForUser } from './db.js';
import { publish, subscribe, busReady } from './bus.js';

// Remote → Local sync. Each device opens ONE authenticated WebSocket; the server pushes a
// ChangeEvent whenever a file that device can see changes. This is the real-time half of
// the hybrid; GET /files/changes (polling) is the safety net for missed pushes.
//
// Registry: userId -> Set<ws>. One user may be signed in on several devices, so we fan a
// change out to every socket they hold. This map is per-PROCESS — across multiple Container
// App replicas a user's socket lives on only one replica, so changes are fanned out via
// Redis pub/sub (Phase 8): every replica subscribes and delivers to ITS local sockets.

const clients = new Map();
const CHANNEL = 'sync';

function add(userId, ws) {
  if (!clients.has(userId)) clients.set(userId, new Set());
  clients.get(userId).add(ws);
}
function remove(userId, ws) {
  const set = clients.get(userId);
  if (set) { set.delete(ws); if (!set.size) clients.delete(userId); }
}

export function connectedUsers() { return clients.size; }

function changeEvent(file, type) {
  return { fileId: file.id, type, ts: file.updatedAt, file };
}

// Deliver a ChangeEvent to this PROCESS's own sockets for the given users.
function deliverLocal(file, type, userIds) {
  const msg = JSON.stringify(changeEvent(file, type));
  for (const uid of new Set(userIds)) {
    const set = clients.get(uid);
    if (!set) continue;
    for (const ws of set) { try { ws.send(msg); } catch { /* dropped socket */ } }
  }
}

// Fan a ChangeEvent out to every device of the given users, ACROSS replicas. With Redis we
// publish once and let each replica's subscription (including this one's) deliver locally —
// a single code path. Without Redis we deliver to our own sockets directly.
export async function emitToUsers(file, type, userIds) {
  if (busReady()) await publish(CHANNEL, JSON.stringify({ file, type, userIds }));
  else deliverLocal(file, type, userIds);
}

// Notify EVERYONE who can see a file (owner + all it's shared with) that it changed.
export async function emitChange(file, type) {
  const targets = [file.uploadedBy, ...(await listShareTargets(file.id))];
  await emitToUsers(file, type, targets);
}

// Subscribe this replica to the cross-replica change channel (call once at startup).
export async function startSyncBus() {
  if (!busReady()) return;
  await subscribe(CHANNEL, (raw) => {
    try {
      const { file, type, userIds } = JSON.parse(raw);
      deliverLocal(file, type, userIds);
    } catch (e) { console.error('sync bus message error:', e.message); }
  });
}

// Polling assembly.
export async function getChanges(userId, since) {
  return listChangesForUser(userId, since);
}

// Attach the WS endpoint to the HTTP server at path /sync. Auth via ?token= (browsers
// can't set headers on a WebSocket). Token-in-URL can leak into logs — fine for this
// learning build; in production prefer a short-lived ticket or a subprotocol header.
export function attachSyncWS(server) {
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/sync') { socket.destroy(); return; }
    const claims = verifyToken(url.searchParams.get('token') || '');
    if (!claims) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      add(claims.sub, ws);
      ws.send(JSON.stringify({ type: 'connected', userId: claims.sub }));
      ws.on('close', () => remove(claims.sub, ws));
      ws.on('error', () => remove(claims.sub, ws));
    });
  });
  return wss;
}
