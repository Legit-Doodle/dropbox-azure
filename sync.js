import { WebSocketServer } from 'ws';
import { verifyToken } from './auth.js';
import { getFile, listShareTargets, listChangesForUser } from './db.js';

// Remote → Local sync. Each device opens ONE authenticated WebSocket; the server pushes a
// ChangeEvent whenever a file that device can see changes. This is the real-time half of
// the hybrid; GET /files/changes (polling) is the safety net for missed pushes.
//
// Registry: userId -> Set<ws>. One user may be signed in on several devices, so we fan a
// change out to every socket they hold. This map is per-PROCESS — across multiple Container
// App replicas a user's socket lives on only one replica, so Phase 8 adds Redis pub/sub to
// fan changes to whichever replica holds the socket.

const clients = new Map();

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

// Send a ChangeEvent to every device of the given users (only those currently connected).
export function emitToUsers(file, type, userIds) {
  const msg = JSON.stringify(changeEvent(file, type));
  for (const uid of new Set(userIds)) {
    const set = clients.get(uid);
    if (!set) continue;
    for (const ws of set) { try { ws.send(msg); } catch { /* dropped socket */ } }
  }
}

// Notify EVERYONE who can see a file (owner + all it's shared with) that it changed.
export async function emitChange(file, type) {
  const targets = [file.uploadedBy, ...(await listShareTargets(file.id))];
  emitToUsers(file, type, targets);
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
