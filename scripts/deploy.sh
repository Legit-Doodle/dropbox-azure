#!/usr/bin/env bash
# Deploy dropbox-azure to Azure Container Apps with N replicas + an internal Redis,
# so cross-replica sync (Phase 8) works in the cloud. Run from the repo root.
# Requires: az (logged in) and a populated .env (Cosmos + Storage from Phase 1).
# Usage: ./scripts/deploy.sh
set -euo pipefail

RG="${RG:-rg-dropbox-learn}"
LOCATION="${LOCATION:-centralindia}"
ENVNAME="${ENVNAME:-dropbox-env}"
IMAGE_TAG="${IMAGE_TAG:-v1}"
APP=dropbox-app
REDIS=dbx-redis

set -a; . ./.env; set +a                 # COSMOS_*, STORAGE_*, AUTH_SECRET
AUTH_SECRET="${AUTH_SECRET:-$(openssl rand -hex 32)}"

echo "==> 1/5  ACR (build the image in the cloud — no local Docker needed)"
ACR="${ACR:-acrdropbox$(openssl rand -hex 3)}"; echo "$ACR" > .acr-name
az acr create -n "$ACR" -g "$RG" --sku Basic --admin-enabled true -o none
ACR_LOGIN=$(az acr show -n "$ACR" -g "$RG" --query loginServer -o tsv)
az acr build -r "$ACR" -t "$APP:$IMAGE_TAG" . -o none

echo "==> 2/5  Container Apps environment"
az containerapp env create -n "$ENVNAME" -g "$RG" -l "$LOCATION" -o none

echo "==> 3/5  Internal Redis (TCP ingress) — the cross-replica sync bus"
az containerapp create -n "$REDIS" -g "$RG" --environment "$ENVNAME" \
  --image redis:7-alpine --cpu 0.25 --memory 0.5Gi --min-replicas 1 --max-replicas 1 \
  --ingress internal --transport tcp --target-port 6379 --exposed-port 6379 -o none

echo "==> 4/5  The app — external ingress, 2..4 replicas (proves multi-replica sync)"
ACR_USER=$(az acr credential show -n "$ACR" --query username -o tsv)
ACR_PASS=$(az acr credential show -n "$ACR" --query "passwords[0].value" -o tsv)
az containerapp create -n "$APP" -g "$RG" --environment "$ENVNAME" \
  --image "$ACR_LOGIN/$APP:$IMAGE_TAG" \
  --registry-server "$ACR_LOGIN" --registry-username "$ACR_USER" --registry-password "$ACR_PASS" \
  --ingress external --target-port 3000 --min-replicas 2 --max-replicas 4 \
  --secrets cosmos-key="$COSMOS_KEY" storage-key="$STORAGE_KEY" auth-secret="$AUTH_SECRET" \
  --env-vars NODE_ENV=production \
    COSMOS_ENDPOINT="$COSMOS_ENDPOINT" COSMOS_KEY=secretref:cosmos-key COSMOS_DB="${COSMOS_DB:-dropbox}" \
    STORAGE_ACCOUNT="$STORAGE_ACCOUNT" STORAGE_KEY=secretref:storage-key STORAGE_CONTAINER="${STORAGE_CONTAINER:-files}" \
    AUTH_SECRET=secretref:auth-secret REDIS_URL="redis://$REDIS:6379" ENABLE_DEV_TOKEN=1 \
  -o none

echo "==> 5/5  Done"
FQDN=$(az containerapp show -n "$APP" -g "$RG" --query properties.configuration.ingress.fqdn -o tsv)
echo "$FQDN" > .app-fqdn
echo ""
echo "App is live at: https://$FQDN"
echo "Health:     curl https://$FQDN/health"
echo "Smoke test: ./scripts/smoke-test.sh https://$FQDN"
