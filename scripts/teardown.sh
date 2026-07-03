#!/usr/bin/env bash
# Pause (scale to zero) or fully delete the Azure resources to stop costs.
# Usage:
#   ./scripts/teardown.sh pause    # scale app + redis to 0 replicas (keeps data)
#   ./scripts/teardown.sh resume   # scale back up
#   ./scripts/teardown.sh delete   # delete the entire resource group (irreversible)
set -euo pipefail
RG="${RG:-rg-dropbox-learn}"
ACTION="${1:-}"

case "$ACTION" in
  pause)
    az containerapp update -n dropbox-app -g "$RG" --min-replicas 0 --max-replicas 0 -o none
    az containerapp update -n dbx-redis   -g "$RG" --min-replicas 0 --max-replicas 0 -o none
    echo "Paused: dropbox-app and dbx-redis scaled to 0. Cosmos/Storage idle cost remains."
    ;;
  resume)
    az containerapp update -n dbx-redis   -g "$RG" --min-replicas 1 --max-replicas 1 -o none
    az containerapp update -n dropbox-app -g "$RG" --min-replicas 2 --max-replicas 4 -o none
    echo "Resumed: dbx-redis=1, dropbox-app=2..4."
    ;;
  delete)
    echo "Deleting resource group $RG ..."
    az group delete -n "$RG" --yes --no-wait
    echo "Delete started (runs in background)."
    ;;
  *)
    echo "usage: $0 {pause|resume|delete}"; exit 1;;
esac
