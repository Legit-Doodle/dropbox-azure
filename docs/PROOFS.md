# Proofs — captured live output

Evidence that the deployed system works. Resource group `rg-dropbox-learn`
(centralindia); app on Azure Container Apps at
`https://dropbox-app.graycliff-17e29f30.centralindia.azurecontainerapps.io`.

## Health — all backends reachable from the cloud app
```json
{"ok":true,"cosmos":true,"storage":true,"bus":true,"wsClients":0}
```
`cosmos` = FileMetadata + shares, `storage` = Blob, `bus` = Redis sync fan-out.

## Running across multiple replicas
```
$ az containerapp replica list -n dropbox-app -g rg-dropbox-learn --query "[].name" -o tsv
dropbox-app--9lrbn9l-74d848b6d5-8v7fn
dropbox-app--9lrbn9l-74d848b6d5-bmz6l
```
Ingress `minReplicas=2, maxReplicas=4, allowInsecure=false`.

## Full smoke suite — green against the LIVE 2-replica URL
Every functional requirement + deep dive, exercised through the load-balanced ingress
(so the WebSocket and the change it reports land on different replicas — cross-replica
sync via Redis):
```
▶ Phase 1 — upload      PASS POST /files ; PUT bytes direct to Blob (201) ; PATCH confirm
▶ Phase 2 — download    PASS read SAS (sp=r) ; bytes match ; non-owner 403
▶ Phase 3 — share       PASS share ; shared read 200 ; shared-with-me ; non-owner re-share 403
▶ Phase 4 — sync        PASS /files/changes ; WebSocket push received ; polling returned it
▶ Phase 5 — large files PASS initiate 3 blocks ; interrupt 1/3 ; resume 2 ; assemble ;
                             20MB downloaded SHA-256 matches ; identical content deduped (0 blocks)
▶ Phase 6 — fast        PASS text compresses to 3.6% ; png skipped ;
                             DELTA SYNC: 1-byte edit re-uploaded only 2/10 chunks ; byte-perfect
▶ Phase 7 — security    PASS download SAS is HTTPS-only (spr=https) ; read SAS 6-min window
✅ all smoke tests passed
```

## Cross-replica sync (local two-process proof)
Two server processes sharing one Redis + Cosmos + Blob; bob's socket on replica A,
alice's change made via replica B:
```
▶ Phase 8 — cross-replica sync (Redis pub/sub)
  PASS bob connected his WebSocket to replica A
  PASS alice uploaded + shared via replica B
  PASS bob received the change on replica A across the bus: created <fileId>
✅ Phase 8 cross-replica sync proof passed
```

## Security posture (verified on the live storage account)
```json
{
  "atRest": true,
  "httpsOnly": true,
  "keySource": "Microsoft.Storage",
  "minTls": "TLS1_2",
  "publicAccess": false
}
```
Encryption at rest (AES-256, Microsoft-managed), HTTPS-only traffic, TLS 1.2 floor,
no anonymous blob access. Every up/download URL is a short-lived, HTTPS-pinned SAS.

## Reproduce
```bash
./scripts/deploy.sh                                    # build + deploy everything
./scripts/set-cors.sh                                  # allow the browser demo (Blob CORS)
./scripts/smoke-test.sh https://<app-fqdn>             # all 8 phases
node scripts/chunk-upload.mjs https://<app-fqdn>       # large-file resume + dedup
node scripts/delta-sync.mjs  https://<app-fqdn>        # compression + CDC delta sync
./scripts/teardown.sh delete                           # remove everything
```

> Note: the resource group captured above was torn down with `./scripts/teardown.sh delete`
> after these proofs were recorded. Re-run `./scripts/deploy.sh` to stand it back up.
