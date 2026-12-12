#!/usr/bin/env bash
# One-time Alexa login so GitHub can upload interaction-model.json and rebuild the model. Run in CloudShell:
#   bash scripts/alexa-login.sh
# Before running: developer.amazon.com -> Login with Amazon -> create a Security Profile, then in its
# Web Settings add this Allowed Return URL:
#   https://ask-cli-static-content.s3-us-west-2.amazonaws.com/html/ask-cli-no-browser.html
# The script stores the client ID, client secret and refresh token in SSM (nothing is printed or pasted elsewhere).
set -euo pipefail
REGION=eu-west-1
P=/home-agent/alexa
RETURN=https://ask-cli-static-content.s3-us-west-2.amazonaws.com/html/ask-cli-no-browser.html
SCOPES="alexa::ask:skills:readwrite alexa::ask:models:readwrite"
export AWS_DEFAULT_REGION=$REGION AWS_PAGER=""
enc() { jq -rn --arg v "$1" '$v|@uri'; }

read -r  -p "Security Profile Client ID: " CID
read -rs -p "Security Profile Client Secret (hidden): " CSEC; echo
echo
echo "1. Open this link, sign in with the Amazon account that owns the skill, and click Allow:"
echo "https://www.amazon.com/ap/oa?client_id=$(enc "$CID")&scope=$(enc "$SCOPES")&response_type=code&redirect_uri=$(enc "$RETURN")"
echo
read -r -p "2. The page then shows an authorization code. Paste it here: " CODE

R=$(curl -sS https://api.amazon.com/auth/o2/token -d grant_type=authorization_code --data-urlencode "code=$CODE" \
  --data-urlencode "client_id=$CID" --data-urlencode "client_secret=$CSEC" --data-urlencode "redirect_uri=$RETURN")
RT=$(echo "$R" | jq -r '.refresh_token // empty')
[ -n "$RT" ] || { echo "Amazon did not return a refresh token: $(echo "$R" | jq -c '{error,error_description}')"; exit 1; }

put() { aws ssm put-parameter --name "$P/$1" --type SecureString --overwrite --value "$2" >/dev/null; }
put lwa-client-id "$CID"; put lwa-client-secret "$CSEC"; put lwa-refresh-token "$RT"

# prove the token works: list the skill's own status
AT=$(curl -sS https://api.amazon.com/auth/o2/token -d grant_type=refresh_token --data-urlencode "refresh_token=$RT" \
  --data-urlencode "client_id=$CID" --data-urlencode "client_secret=$CSEC" | jq -r '.access_token // empty')
SKILL=$(aws lambda get-function-configuration --function-name home-agent-agent \
  --query Environment.Variables.ALEXA_SKILL_ID --output text)
CODE=$(curl -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $AT" \
  "https://api.amazonalexa.com/v1/skills/$SKILL/status?resource=interactionModel")
unset CSEC RT AT
if [ "$CODE" = 200 ]; then echo "Stored in SSM under $P/ and verified against the skill. GitHub can now rebuild the model."
else echo "Stored in SSM, but the check against the skill returned HTTP $CODE. Is this the Amazon account that owns the skill?"; exit 1; fi
