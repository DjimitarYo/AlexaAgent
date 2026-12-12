#!/usr/bin/env bash
# Spotify login for the Alexa agent, run in CloudShell: bash scripts/spotify-login.sh
# Does the PKCE login and stores the refresh token straight in SSM (no copy/paste of the token),
# then checks it with Spotify. Uses the Client ID the deployed Lambda already has.
set -euo pipefail
REGION=eu-west-1
PARAM=/home-agent/spotify-refresh-token
FN=home-agent-agent
REDIRECT=http://127.0.0.1:8888/callback
SCOPES="user-read-playback-state user-modify-playback-state playlist-read-private playlist-modify-private playlist-modify-public user-library-modify"

CID=${1:-$(aws lambda get-function-configuration --region $REGION --function-name $FN \
  --query Environment.Variables.SPOTIFY_CLIENT_ID --output text)}
[ -n "$CID" ] && [ "$CID" != "None" ] || { echo "No Client ID: pass it as the first argument or set SpotifyClientId (RUNBOOK 4d)."; exit 1; }

V=$(openssl rand -base64 96 | tr -d '\n=+/' | cut -c1-64)
C=$(printf %s "$V" | openssl dgst -sha256 -binary | openssl base64 | tr '+/' '-_' | tr -d '=\n')
ENC_SCOPES=${SCOPES// /%20}
echo
echo "1. Open this link and approve:"
echo "https://accounts.spotify.com/authorize?client_id=$CID&response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A8888%2Fcallback&code_challenge_method=S256&code_challenge=$C&scope=$ENC_SCOPES"
echo
echo "2. The browser then shows a page that won't load (127.0.0.1:8888/callback?code=...). That is expected."
read -r -p "   Paste that whole address here: " U
CODE=$(printf %s "$U" | sed -n 's/.*[?&]code=\([^&]*\).*/\1/p')
[ -n "$CODE" ] || { echo "No code= in that address. Run the script again."; exit 1; }

R=$(curl -s https://accounts.spotify.com/api/token -d grant_type=authorization_code --data-urlencode "code=$CODE" \
  -d redirect_uri=$REDIRECT -d client_id="$CID" -d code_verifier="$V")
RT=$(echo "$R" | jq -r '.refresh_token // empty')
if [ -z "$RT" ]; then echo "Login failed:"; echo "$R" | jq '{error, error_description}'; exit 1; fi
aws ssm put-parameter --region $REGION --name $PARAM --type SecureString --overwrite --value "$RT" >/dev/null
echo "Saved to $PARAM (length ${#RT}). Scopes: $(echo "$R" | jq -r .scope)"
unset RT R V C CODE U
echo "Done. No redeploy needed: the Lambda reads the token from SSM on its next refresh."
