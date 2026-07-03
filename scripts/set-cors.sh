#!/usr/bin/env bash
# Configure Blob Storage CORS so a BROWSER can PUT/GET blobs directly via SAS.
# Browser -> Blob is cross-origin, so the storage account must allow the app's origin.
# Usage: ./scripts/set-cors.sh   (run from repo root; needs .env, .storage-name, .app-fqdn)
set -euo pipefail

set -a; . ./.env; set +a
ST=$(cat .storage-name)
ORIGINS="http://localhost:3000"
[ -f .app-fqdn ] && ORIGINS="$ORIGINS https://$(cat .app-fqdn)"

echo "Setting Blob CORS on $ST for origins: $ORIGINS"
# Clear existing blob CORS rules, then add ours.
az storage cors clear --services b --account-name "$ST" --account-key "$STORAGE_KEY" -o none
az storage cors add --services b \
  --methods GET PUT OPTIONS HEAD POST \
  --origins $ORIGINS \
  --allowed-headers '*' --exposed-headers '*' --max-age 3600 \
  --account-name "$ST" --account-key "$STORAGE_KEY" -o none

echo "Done. Current blob CORS rules:"
az storage cors list --services b --account-name "$ST" --account-key "$STORAGE_KEY" \
  --query "[].{origins:AllowedOrigins, methods:AllowedMethods}" -o table
