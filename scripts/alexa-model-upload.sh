#!/usr/bin/env bash
# Uploads interaction-model.json to the Alexa skill (development stage) and waits for the model build.
# Used by the deploy workflow; also works in CloudShell: ALEXA_SKILL_ID=amzn1.ask.skill... bash scripts/alexa-model-upload.sh
# Uses the Skill Package API (export the current package, swap the model file, import it back), because Amazon
# no longer supports the direct "update interaction model" call. Login values come from SSM (scripts/alexa-login.sh).
set -euo pipefail
REGION=${AWS_REGION:-eu-west-1}
P=/home-agent/alexa
API=https://api.amazonalexa.com
MODEL=${1:-interaction-model.json}
warn() { echo "::warning::$*"; }
get() { aws ssm get-parameter --region "$REGION" --name "$P/$1" --with-decryption --query Parameter.Value --output text 2>/dev/null; }

CID=$(get lwa-client-id) && CSEC=$(get lwa-client-secret) && RT=$(get lwa-refresh-token) || {
  warn "interaction-model.json changed but the Alexa login is not set up (scripts/alexa-login.sh). Paste the model in the Alexa console and press Build."
  exit 0; }
echo "::add-mask::$CSEC"; echo "::add-mask::$RT"
: "${ALEXA_SKILL_ID:?ALEXA_SKILL_ID is not set}"
jq -e '.interactionModel.languageModel.invocationName' "$MODEL" >/dev/null || { echo "$MODEL is not an interaction model."; exit 1; }

AT=$(curl -sS https://api.amazon.com/auth/o2/token -d grant_type=refresh_token --data-urlencode "refresh_token=$RT" \
  --data-urlencode "client_id=$CID" --data-urlencode "client_secret=$CSEC" | jq -r '.access_token // empty')
[ -n "$AT" ] || { echo "Amazon rejected the stored login. Run scripts/alexa-login.sh again in CloudShell."; exit 1; }
echo "::add-mask::$AT"
AUTH="Authorization: Bearer $AT"
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT

# POST that answers 202 with a Location header -> print the location path
start() { curl -sS -D "$W/h" -o "$W/b" -X POST -H "$AUTH" "$@" >/dev/null
  grep -qE '^HTTP/[0-9.]+ 202' "$W/h" || { { echo "Alexa API refused the request:"; head -1 "$W/h"; cat "$W/b"; echo; } >&2; exit 1; }
  tr -d '\r' < "$W/h" | sed -n 's/^[Ll]ocation: *//p' | tail -1; }
# poll a status path until it stops being IN_PROGRESS; leaves the body in $W/status.json
wait_for() { local i s url=$1
  case "$url" in http*) ;; *) url="$API$url" ;; esac
  for i in $(seq 1 90); do
    curl -sS -H "$AUTH" "$url" -o "$W/status.json"; s=$(jq -r '.status // "UNKNOWN"' "$W/status.json")
    [ "$s" = IN_PROGRESS ] || { echo "$s"; return; }
    sleep 4
  done; echo TIMEOUT; }

echo "Exporting the current skill package..."
LOC=$(start -H 'Content-Length: 0' "$API/v1/skills/$ALEXA_SKILL_ID/stages/development/exports")
[ "$(wait_for "$LOC")" = SUCCEEDED ] || { echo "Export failed:"; cat "$W/status.json"; exit 1; }
ETAG=$(jq -r '.skill.eTag // empty' "$W/status.json")
curl -sS -o "$W/pkg.zip" "$(jq -r .skill.location "$W/status.json")"
mkdir "$W/pkg" && unzip -q "$W/pkg.zip" -d "$W/pkg"

mapfile -t LOCALES < <(find "$W/pkg" -path '*interactionModels/custom/*.json')
[ "${#LOCALES[@]}" -gt 0 ] || { echo "The exported package has no interactionModels/custom/*.json; layout:"; (cd "$W/pkg" && find . -maxdepth 3); exit 1; }
for f in "${LOCALES[@]}"; do cp "$MODEL" "$f"; echo "  model replaced for locale $(basename "$f" .json)"; done
(cd "$W/pkg" && zip -qr "$W/new.zip" .)

echo "Uploading..."
UP=$(curl -sS -X POST -H "$AUTH" -H 'Content-Length: 0' "$API/v1/skills/uploads" | jq -r '.uploadUrl // empty')
[ -n "$UP" ] || { echo "Could not get an upload URL."; exit 1; }
curl -sS -f -X PUT --data-binary "@$W/new.zip" -H 'Content-Type:' "$UP" >/dev/null   # no content type, as the ASK CLI does
BODY=$(jq -nc --arg l "$UP" '{location:$l}')
LOC=$(start -H 'Content-Type: application/json' ${ETAG:+-H "If-Match: $ETAG"} -d "$BODY" "$API/v1/skills/$ALEXA_SKILL_ID/imports")

echo "Building the model (usually under a minute)..."
S=$(wait_for "$LOC")
if [ "$S" = SUCCEEDED ]; then echo "Alexa model built for ${#LOCALES[@]} locale(s)."
else echo "Model build $S:"; jq '.skill.resources // .' "$W/status.json"; exit 1; fi
