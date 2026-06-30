#!/usr/bin/env bash
# Smoke test for dropbox-azure. Grows one section per phase.
# Usage: ./scripts/smoke-test.sh [BASE_URL]   (default http://localhost:3000)
set -euo pipefail

BASE="${1:-http://localhost:3000}"
jqpy() { python3 -c "import sys,json;print(json.load(sys.stdin)$1)"; }
pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; exit 1; }

echo "▶ health"
curl -fs "$BASE/health" | grep -q '"ok":true' && pass "service up" || fail "health"

# ── Phase 1: FR1 upload (direct-to-Blob via SAS) ──────────────────────────────
echo "▶ Phase 1 — upload"
TOKEN=$(curl -fs -X POST "$BASE/dev/token" -H 'Content-Type: application/json' \
  -d '{"sub":"alice"}' | jqpy "['token']")

TMP=$(mktemp); echo "hello from smoke-test $(date)" > "$TMP"
SIZE=$(wc -c < "$TMP" | tr -d ' ')

RESP=$(curl -fs -X POST "$BASE/files" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"name\":\"smoke.txt\",\"size\":$SIZE,\"mimeType\":\"text/plain\"}")
FILE_ID=$(echo "$RESP" | jqpy "['file']['id']")
UPLOAD_URL=$(echo "$RESP" | jqpy "['uploadUrl']")
[ -n "$FILE_ID" ] && pass "POST /files -> $FILE_ID" || fail "POST /files"

CODE=$(curl -s -o /dev/null -w '%{http_code}' -X PUT \
  -H "x-ms-blob-type: BlockBlob" -H "Content-Type: text/plain" \
  --data-binary @"$TMP" "$UPLOAD_URL")
[ "$CODE" = "201" ] && pass "PUT bytes direct to Blob (201)" || fail "blob PUT ($CODE)"

STATUS=$(curl -fs -X PATCH "$BASE/files/$FILE_ID" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"status":"uploaded"}' | jqpy "['status']")
[ "$STATUS" = "uploaded" ] && pass "PATCH confirm -> uploaded" || fail "confirm ($STATUS)"

rm -f "$TMP"
echo "✅ all smoke tests passed"
