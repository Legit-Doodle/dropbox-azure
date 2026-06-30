# Dropbox / File-Storage on Azure — a guided system-design build

A working, deployable implementation of the
[HelloInterview "Design Dropbox" system-design problem](https://www.hellointerview.com/learn/system-design/problem-breakdowns/dropbox),
built step-by-step on **Microsoft Azure** for learning. Every component maps directly to a
box in the reference design, and every scaling decision is driven by one of the
non-functional requirements.

> Learning project, not production Dropbox. Auth and the sync agent are intentionally
> simplified; the focus is the architecture and the trade-offs behind each piece.

## The problem
**Functional requirements**
1. Upload a file from any device.
2. Download a file from any device.
3. Share a file with other users + view files shared with you.
4. Auto-sync files across devices.

**Non-functional:** highly available (availability > consistency), files up to 50GB,
secure + reliable (recoverable), low latency for upload/download/sync.

**Core entities:** File, FileMetadata, User.

## Design → Azure mapping
| HelloInterview (AWS/generic)  | This build (Azure)                          | Why |
|-------------------------------|---------------------------------------------|-----|
| API Gateway / Load Balancer   | Container Apps ingress                       | entry, TLS, WS |
| File Service (control plane)  | One Node service on Container Apps           | coordinates; never in data path |
| S3 (raw bytes)                | **Azure Blob Storage**                       | object store for files/chunks |
| S3 pre-signed URLs            | **Blob SAS tokens**                          | client up/downloads DIRECT, bypass app |
| S3 Multipart Upload           | **Block Blobs** (Put Block / Put Block List) | chunked, resumable large-file upload |
| DynamoDB (metadata + shares)  | **Cosmos DB for NoSQL** (serverless)         | metadata + share/ACL table |
| CloudFront CDN + signed URL   | **Azure Front Door / CDN**                   | edge-cached fast downloads |
| WebSocket sync push           | **WebSocket + Redis pub/sub**                | remote→local change push |
| Encryption at rest            | **Storage Service Encryption** (AES-256)     | secure at rest |

_Detailed phase-by-phase notes, source layout, run/deploy/teardown instructions and proofs
are filled in as the build progresses (see plan + commits)._
