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

# ── Phase 2: FR2 download (direct-from-Blob via read SAS) ──────────────────────
echo "▶ Phase 2 — download"
DURL=$(curl -fs "$BASE/files/$FILE_ID" -H "Authorization: Bearer $TOKEN" | jqpy "['downloadUrl']")
echo "$DURL" | grep -q 'sp=r' && pass "GET /files/:id -> read SAS (sp=r)" || fail "download URL perms"

DL=$(mktemp)
curl -fsL "$BASE/files/$FILE_ID/content" -H "Authorization: Bearer $TOKEN" -o "$DL"
diff -q "$TMP" "$DL" >/dev/null && pass "downloaded bytes match original" || fail "integrity mismatch"

BOB=$(curl -fs -X POST "$BASE/dev/token" -H 'Content-Type: application/json' \
  -d '{"sub":"bob"}' | jqpy "['token']")
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/files/$FILE_ID" -H "Authorization: Bearer $BOB")
[ "$CODE" = "403" ] && pass "non-owner read denied (403)" || fail "authz ($CODE)"

# ── Phase 3: FR3 share + view shared (ACL) ────────────────────────────────────
echo "▶ Phase 3 — share"
curl -fs -X POST "$BASE/files/$FILE_ID/share" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"users":["bob"]}' >/dev/null
pass "alice shares file with bob"

CODE=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/files/$FILE_ID" -H "Authorization: Bearer $BOB")
[ "$CODE" = "200" ] && pass "shared user can now read (200)" || fail "post-share read ($CODE)"

BDL=$(mktemp)
curl -fsL "$BASE/files/$FILE_ID/content" -H "Authorization: Bearer $BOB" -o "$BDL"
diff -q "$TMP" "$BDL" >/dev/null && pass "shared user downloads matching bytes" || fail "shared integrity"

COUNT=$(curl -fs "$BASE/files/shared" -H "Authorization: Bearer $BOB" | jqpy "['files'].__len__()")
[ "$COUNT" -ge 1 ] && pass "appears in bob's shared-with-me ($COUNT)" || fail "shared list empty"

CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/files/$FILE_ID/share" \
  -H "Authorization: Bearer $BOB" -H 'Content-Type: application/json' -d '{"users":["carol"]}')
[ "$CODE" = "403" ] && pass "non-owner re-share denied (403)" || fail "reshare authz ($CODE)"

# ── Phase 4: FR4 sync (hybrid push + poll) ────────────────────────────────────
echo "▶ Phase 4 — sync"
CNT=$(curl -fs "$BASE/files/changes?since=" -H "Authorization: Bearer $TOKEN" | jqpy "['changes'].__len__()")
[ "$CNT" -ge 1 ] && pass "GET /files/changes returns changes ($CNT)" || fail "changes feed empty"
if command -v node >/dev/null 2>&1; then
  node "$(dirname "$0")/sync-check.mjs" "$BASE"   # WS push + polling proof (self-asserts)
else
  echo "  SKIP ws push proof (node not found)"
fi

# ── Phase 5: DD1 large files (chunked, resumable, deduped) ─────────────────────
if command -v node >/dev/null 2>&1; then
  node "$(dirname "$0")/chunk-upload.mjs" "$BASE"   # chunk/resume/dedup proof (self-asserts)
else
  echo "  SKIP large-file proof (node not found)"
fi

# ── Phase 6: DD2 fast — compression + delta sync (CDC) ─────────────────────────
if command -v node >/dev/null 2>&1; then
  node "$(dirname "$0")/delta-sync.mjs" "$BASE"     # compression + CDC delta proof (self-asserts)
else
  echo "  SKIP delta-sync proof (node not found)"
fi

# ── Phase 7: DD3 security — HTTPS-pinned, short-lived SAS ──────────────────────
echo "▶ Phase 7 — security"
DURL=$(curl -fs "$BASE/files/$FILE_ID" -H "Authorization: Bearer $TOKEN" | jqpy "['downloadUrl']")
echo "$DURL" | grep -q 'spr=https' && pass "download SAS is HTTPS-only (spr=https)" || fail "SAS not https-pinned"
WIN=$(echo "$DURL" | python3 -c "
import sys,urllib.parse,datetime
q=urllib.parse.parse_qs(urllib.parse.urlparse(sys.stdin.read().strip()).query)
st=datetime.datetime.fromisoformat(q['st'][0].replace('Z','+00:00'))
se=datetime.datetime.fromisoformat(q['se'][0].replace('Z','+00:00'))
print(int((se-st).total_seconds()//60))")
[ "$WIN" -le 11 ] && pass "read SAS short-lived (${WIN} min window)" || fail "read SAS TTL too long (${WIN} min)"

rm -f "$TMP" "$DL" "$BDL"
echo "✅ all smoke tests passed"
