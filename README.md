# Dropbox / File-Storage on Azure — a guided system-design build

A working, deployed implementation of the
[HelloInterview "Design Dropbox" system-design problem](https://www.hellointerview.com/learn/system-design/problem-breakdowns/dropbox),
built step-by-step on **Microsoft Azure** for learning. Every component maps directly to a
box in the reference design, and every scaling decision is driven by one of the
non-functional requirements.

It runs as a single Node.js service (HTTP API + WebSocket sync service + Redis sync
subscriber) that acts purely as a **control plane** — file bytes never flow through it.
Backed by **Cosmos DB** (metadata), **Blob Storage** (bytes), and **Redis** (cross-replica
sync), deployed to **Azure Container Apps** across multiple replicas.

> Learning project, not production Dropbox. Auth and the sync agent are intentionally
> simplified; the focus is the architecture and the trade-offs behind each piece.

---

## Screenshots

**Interactive design walkthrough** — `docs/design-visualization.html`: an architecture diagram with
clickable, step-through request flows (upload, download, share, sync, large files, delta sync).

![Interactive design visualization](docs/screenshot-visualization.png)

**In-browser upload demo** — `webapp.html` (served at `/`): the file is chunked & SHA-256'd in the
browser, each 8 MB block is uploaded **directly to Blob** with a live progress bar, and it supports
pause/resume + instant dedup.

![Browser upload demo](docs/screenshot-demo.png)

---

## The problem
**Functional requirements**
1. Upload a file from any device.
2. Download a file from any device.
3. Share a file with other users + view files shared with you.
4. Auto-sync files across devices.

**Non-functional:** highly available (availability > consistency), files up to 50GB,
secure + reliable (recoverable), low latency for upload/download/sync.

**Core entities:** File (bytes), FileMetadata, User.

---

## Architecture

```
                       ┌──────────────────────────── Azure ─────────────────────────────┐
                       │                                                                 │
 Client ──HTTPS──▶     │  ┌────────── dropbox-app (Container App, 2..4 replicas) ──────┐ │
        ──WSS───▶      │  │   Express control plane  +  WebSocket sync  +  Redis sub    │ │
                       │  └──┬─────────────┬───────────────────────────┬───────────────┘ │
   bytes go DIRECT     │     │ metadata    │ sign SAS                   │ pub/sub          │
   client⇄Blob via SAS │     ▼             ▼                            ▼                  │
                       │  Cosmos DB    Blob Storage                  Redis (internal       │
                       │  (FileMeta,   (file bytes + content-         Container App):       │
                       │   shares)      addressed chunks)             cross-replica sync    │
                       └─────────────────────────────────────────────────────────────────┘
     ▲ bytes never transit the app — client PUT/GETs Blob directly with a short-lived SAS
```

### Design → Azure mapping
| HelloInterview (AWS/generic)  | This build (Azure)                          | Why |
|-------------------------------|---------------------------------------------|-----|
| API Gateway / Load Balancer   | Container Apps ingress                       | entry, TLS, WS, N replicas |
| File Service (control plane)  | One Node service on Container Apps           | coordinates; never in data path |
| S3 (raw bytes)                | **Azure Blob Storage**                       | object store for files/chunks |
| S3 pre-signed URLs            | **Blob SAS tokens** (HTTPS-pinned, short TTL)| client up/downloads DIRECT, bypass app |
| S3 Multipart Upload           | **Block Blobs** (Put Block / Put Block List) | chunked, resumable large-file upload |
| DynamoDB (metadata + shares)  | **Cosmos DB for NoSQL** (serverless)         | metadata + share/ACL edges |
| CloudFront CDN + signed URL   | Azure Front Door / CDN (concept)             | edge-cached fast downloads |
| WebSocket sync push           | **WebSocket + Redis pub/sub**                | remote→local change push across replicas |
| Encryption at rest            | **Storage Service Encryption** (AES-256)     | secure at rest |

---

## How it was built (phase by phase)
Each phase is a working, committed milestone that introduces exactly one capability (and one
service) when the design first needs it.

| Phase | Requirement / Deep dive | What it adds |
|------:|-------------------------|--------------|
| 1 | FR1 upload | `POST /files` → metadata + **SAS upload URL**; client PUTs bytes direct to Blob; `PATCH` confirms |
| 2 | FR2 download | `GET /files/:id` → short-lived **read SAS**; `GET /files/:id/content` 302→Blob |
| 3 | FR3 share | `POST /files/:id/share` writes ACL **edges** in Cosmos; `GET /files/shared`; `canRead` gate |
| 4 | FR4 sync | hybrid: **WebSocket push** + `GET /files/changes?since=` polling safety net |
| 5 | **DD1** large files | client **chunking** + **SHA-256 fingerprint**; resumable **Block Blob** upload; **dedup** |
| 6 | **DD2** fast | **Content-Defined Chunking** delta sync; smart **gzip**; adaptive chunk size |
| 7 | **DD3** security | HTTPS-pinned split-TTL SAS; verified encryption-at-rest + TLS 1.2; ACL enforcement |
| 8 | deploy + scale | Dockerize → ACR → Container Apps (2..4 replicas); **Redis pub/sub** cross-replica sync |
| 9 | productionize | scripts, this README, `docs/PROOFS.md` |

---

## Source layout
| File | Responsibility |
|------|----------------|
| `server.js`   | HTTP API + WebSocket sync server + boots the Redis sync subscriber |
| `config.js`   | Single env-driven config + fail-fast validation |
| `db.js`       | Cosmos data layer (FileMetadata, share ACL edges, change feed) |
| `blob.js`     | Blob Storage: SAS signing, Block Blob assemble, content-addressed chunks |
| `auth.js`     | HMAC-signed tokens + `requireAuth` (identity from token, never the body) |
| `sync.js`     | WebSocket registry + change fan-out (local + Redis) |
| `bus.js`      | Redis pub/sub — cross-replica sync |
| `cdc.js`      | Content-Defined Chunking (rolling hash) + smart-compression policy |
| `Dockerfile`  | Container image |
| `webapp.html` | In-browser upload demo (served at `GET /`) |
| `scripts/`    | `deploy.sh`, `set-cors.sh`, `teardown.sh`, `smoke-test.sh`, and per-phase proof clients |

### Key endpoints
| Method & path | Purpose |
|---------------|---------|
| `POST /files` | single-shot upload: metadata + SAS upload URL |
| `PATCH /files/:id` | confirm upload (verifies the blob exists) |
| `GET /files/:id` · `GET /files/:id/content` | metadata + read SAS · 302 to bytes |
| `POST /files/:id/share` · `GET /files/shared` | grant read (ACL edge) · view shared-with-me |
| `GET /files/changes?since=` · `ws://…/sync?token=` | poll changes · real-time push |
| `POST /files/initiate` · `PATCH /files/:id/chunks` · `POST /files/:id/complete` | large-file chunked/resumable upload |
| `POST /chunks/probe` · `POST /files/commit-manifest` · `GET /files/:id/manifest` | delta-sync: dedup probe · store version · chunked download |

Identity (`uploadedBy` / who-can-read) always comes from the signed token, never the request body.

---

## Run locally
```bash
npm install
cp .env.example .env     # fill COSMOS_*, STORAGE_* (and AUTH_SECRET = openssl rand -hex 32)
# optional cross-replica sync: docker run -d --name redis -p 6379:6379 redis:7-alpine
#   then set REDIS_URL=redis://localhost:6379
node server.js
./scripts/smoke-test.sh http://localhost:3000
```

## Deploy to Azure
```bash
az login
./scripts/deploy.sh                          # ACR build → Container Apps env → Redis → app (2..4 replicas)
./scripts/set-cors.sh                         # allow the browser demo to PUT/GET Blob directly
./scripts/smoke-test.sh https://<app-fqdn>   # prints at the end of deploy
```
See [`docs/PROOFS.md`](docs/PROOFS.md) for captured live output.

## Browser upload demo
Open the app URL (`https://<app-fqdn>/`) in a browser: `webapp.html` (served by the app) is a
live demo that chunks + SHA-256s a file **in the browser**, uploads each 8&nbsp;MB block
**directly to Blob** via a signed URL with a real progress bar, and supports **pause/resume**
and **instant dedup** (upload the same file twice). Because the browser PUTs cross-origin to
Blob, run `./scripts/set-cors.sh` once to allow the app origin.

## Teardown & cost
```bash
./scripts/teardown.sh pause     # scale app + redis to 0 (stop compute cost, keep data)
./scripts/teardown.sh resume
./scripts/teardown.sh delete    # delete the whole resource group (irreversible)
```
Cheapest tiers throughout: Cosmos **serverless**, Storage **Standard_LRS**, ACR **Basic**,
self-hosted Redis container, Container Apps **consumption**. `pause` when idle.

---

## Key design lessons
- **The server is a control plane, not a data plane.** Bytes go client⇄Blob directly via
  short-lived SAS URLs; the app only stores metadata and signs URLs. This is what lets a
  tiny service handle 50GB files and scale cheaply.
- **Two data problems, two stores.** Durable metadata (name, size, owner, ACL) → Cosmos;
  raw bytes → Blob. Never mix them.
- **Chunking buys three things at once:** progress bars, resumable uploads (Block Blobs +
  Get Block List), and — with content addressing — dedup.
- **Fixed chunks break delta sync; CDC fixes it.** Content-Defined Chunking anchors chunk
  boundaries to content via a rolling hash, so a 1-byte edit re-uploads ~1 chunk, not the
  whole file.
- **Signing a URL is the authorization decision.** `canRead = owner ∨ share-edge`; a leaked
  SAS is a bearer token, so it's HTTPS-pinned and expires in minutes.
- **In-memory state doesn't survive scale-out.** A user's WebSocket lives on one replica;
  Redis pub/sub fans change events to whichever replica holds it.
