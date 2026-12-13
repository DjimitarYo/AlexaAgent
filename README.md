# Alexa → Claude agent (self-hosted)

"Alexa, ask agent to turn off the living room lights"
→ Alexa transcribes the speech → your server → Claude decides → calls your webhook → speaks + shows the answer on the Echo Show.

## 1. Host the server
```
cp .env.example .env        # fill ANTHROPIC_API_KEY
docker compose up -d --build
```
Alexa only calls HTTPS endpoints with a trusted certificate. The easiest route is a Cloudflare Tunnel (free):
Cloudflare Zero Trust → Networks → Tunnels → Create → copy the token into `CLOUDFLARE_TUNNEL_TOKEN`
→ Public hostname `alexa.yourdomain.com` → service `http://agent:3000`.
Check `https://alexa.yourdomain.com/health` returns `ok`.
(Alternatives: Caddy/nginx with Let's Encrypt, or ngrok for quick tests.)

## 2. Create the skill
1. developer.amazon.com/alexa/console/ask → Create Skill → name "Home Agent", type Custom, hosting "Provision your own", template "Start from scratch".
2. Use the same language/locale as your Echo (e.g. English (UK) or English (US)). A skill only works on devices set to one of its locales.
3. Interaction Model → JSON Editor → paste `interaction-model.json` → Save → Build.
4. Interfaces → enable "Alexa Presentation Language" (shows answers on the screen) → Save → Build again.
5. Endpoint → HTTPS → `https://alexa.yourdomain.com/alexa` → certificate option "My development endpoint has a certificate from a trusted certificate authority".
6. Copy the Skill ID into `.env` as `ALEXA_SKILL_ID`, then `docker compose up -d`.

## 3. Test
- Console → Test tab → enable "Development" → type "open agent".
- On the Echo Show (same Amazon account): "Alexa, open agent", then talk normally.
- Optional lock-down: copy your `userId` from the logs into `ALLOWED_USER_IDS`.

You never need to publish the skill. Development mode works on every device on your account.

## 4. Add your own automations
Copy `automations.example.json` to `automations.json` (gitignored: webhook URLs are unauthenticated secrets) and add a name,
description and webhook URL. The description is what Claude reads to decide when to use it. Entries whose URL still contains
`REPLACE` are skipped. On Lambda the URL must be internet-reachable, e.g. a Home Assistant Cloud webhook (see ../RUNBOOK.md section 7).
`"confirm": true` makes the agent ask before running it. Restart: `docker compose restart agent`.
Any webhook works: Home Assistant, n8n, Power Automate / Logic Apps, your own .NET API.

## Limits
- Alexa waits about 8 s. Long agent runs keep going in the background: say "what is the result" to collect them.
- Alexa's own speech recognition produces the text. The catch-all slot passes it through as-is.
- Session memory lasts only while the conversation is open (last 10 turns).

## Option B: Azure Functions (Flex Consumption, Node 22)
The same skill code runs through `src/functions/alexa.js`. Signature and timestamp checks stay on.
```
az login
az group create -n rg-alexa-agent -l westeurope
az storage account create -n <uniquestorage> -g rg-alexa-agent -l westeurope --sku Standard_LRS
az functionapp create -n <app-name> -g rg-alexa-agent -s <uniquestorage> \
  --flexconsumption-location westeurope --runtime node --runtime-version 22 --instance-memory 2048
az functionapp scale config always-ready set -n <app-name> -g rg-alexa-agent --settings http=1   # avoids cold starts
az functionapp config appsettings set -n <app-name> -g rg-alexa-agent --settings \
  ANTHROPIC_API_KEY=... ALEXA_SKILL_ID=amzn1.ask.skill... ALLOWED_USER_IDS= CLAUDE_MODEL=claude-sonnet-5-5 TZ_NAME=Europe/Sofia
func azure functionapp publish <app-name>
```
Alexa endpoint: `https://<app-name>.azurewebsites.net/api/alexa`, certificate option
"My development endpoint is a sub-domain of a domain that has a wildcard certificate from a certificate authority".
Better secret handling: put the API key in Key Vault and reference it from the app setting
(`@Microsoft.KeyVault(SecretUri=...)`) with the app's managed identity.
Note: in Azure the webhooks in automations.json must be reachable from the internet (Power Automate, a public API,
or Home Assistant via Nabu Casa / a tunnel). `homeassistant.local` won't resolve there.

## Option C: AWS Lambda (SAM, one command)
Alexa invokes the function directly, so you don't need a public URL, a certificate or signature-checking code.
Slow answers run in a second async invocation and are stored in DynamoDB (items expire after 1 h).
Prereqs: AWS account, AWS CLI (`aws configure`), SAM CLI, Node 22.
1. Create the skill in the Alexa console first (steps 2.1-2.4 above) and copy its Skill ID.
2. Store the Anthropic API key in SSM (once; paste the key when prompted), then deploy (Ireland, closest Alexa EU region):
   ```
   read -rs -p "Key: " K && aws ssm put-parameter --region eu-west-1 --name /home-agent/anthropic-api-key --type SecureString --value "$K"; unset K
   sam build
   sam deploy --guided --region eu-west-1
   ```
   Answer the prompts: stack name `home-agent`, AlexaSkillId, keep the default AnthropicApiKeyParam, leave AllowedUserIds empty for now.
3. Copy the `FunctionArn` output. In the Alexa console go to Endpoint, choose AWS Lambda ARN, paste it as Default Region, then Save.
4. Test ("open agent"). Find your userId in CloudWatch Logs (`sam logs -n AgentFunction --tail`),
   then set AllowedUserIds in samconfig.toml and run `sam build && sam deploy` (see the Workflow section below).
Update later: edit code or automations.json, then `sam build && sam deploy`.


## v2: what's new
- Speech vs screen: the agent answers with <speech> (conversational, short) and <display> (title, bullets, numbered steps).
  The Echo Show renders the display as a scrollable card. Recipes: gist spoken, full ingredients/steps on screen.
- Built-in shopping list (DynamoDB): "add chia seeds to my shopping list", "what's on my list", "remove milk".
  (Alexa's own shopping list can't be used: Amazon closed the List API to skills in July 2024.)
- Long-term memory: "remember that I'm vegetarian" / "what do you remember about me" / "forget ...".
- Conversation continues across sessions for 6 hours (history stored per user).
- Web search (Claude's built-in tool, max 3 searches per answer, localised to Bulgaria).
- The agent only offers actions it has tools for.

## v3: data tools and cost guards
- get_weather: Open-Meteo forecast (free, no key). Ski resorts get base and top-of-mountain weather, freezing level and new snow.
- get_weather extras for Bulgaria (all free, no keys, best effort): official NIMH warnings for the place's region from the
  Meteoalarm feed (only yellow and above are spoken), air quality for towns (Open-Meteo, CAMS model), sea temperature and
  waves for Black Sea places (Open-Meteo marine), and summit weather for peaks (Musala, Vihren, Cherni Vrah, Botev,
  Malyovitsa, Seven Rila Lakes). The ski report also shows a warning for the resort's region.
- get_bg_calendar (bgcal.js, no network): Bulgarian public holidays with the moved-day-off rule, Orthodox Easter, and the
  major name days by date or by first name (Latin spellings such as "Dimitar" are matched to Cyrillic).
- get_road_info: Bulgarian roads from local public sources, no keys. Official АПИ closures, roadworks, reversible lanes and
  weather warnings (traffic.api.bg) filtered to the roads on the way (Bansko, Borovets, Pamporovo routes are built in; other
  places use the regions on a straight line), plus BGtoll toll-camera congestion (bgtoll.bg, current vs usual speed,
  every 15 min). No drive times: no free local ETA source exists.
- get_ski_report: Bansko, Borovets, Pamporovo, Dobrinishte. skiresort.com snow report (status, open lifts/km, snow depth,
  report date) plus the resort's own site: banskoski.com and borovets-bg.com (lift and slope lists, snow cover),
  pamporovo.me (open counts and notice). Vitosha publishes no live lift status, so it uses web_search.
- If both road feeds fail, the tool tells Claude to search today's Bulgarian road reports ("пътна обстановка") instead.
- Weather, road and ski answers are cached (30 min / 5 min / 30 min) in DataTable under the pseudo-user `_cache`; the big
  road feeds are kept in memory only. Each fetch logs `[api] <source> HTTP <status> bytes=.. ms=..`.
- Cost guards: max 6 tool calls per question, `[cost]` log line per answer, daily total in DataTable (`_usage`), and a soft
  daily budget (DailyBudgetUsd, default $3): above it the agent uses Haiku without web tools until midnight.
Update an existing deployment: upload the new zip to CloudShell, then
  unzip -o alexa-agent.zip && cd alexa-agent && sam build && sam deploy
(-o overwrites the code but keeps samconfig.toml, so your Skill ID, key and userId are reused.)
Re-paste interaction-model.json in the Alexa console and click Build (new sample phrases help recognition).

## v4: Spotify music
- play_music: Claude works out the real title and artist from a vague or misheard description (its own knowledge, or one
  web search), then searches Spotify precisely and plays the top hit on the Echo as a Spotify Connect device.
- music_control: pause, resume, next, previous, volume (set / up / down), queue a song, what's playing.
- When music starts the skill says one short line and closes the session (no screen card, no reprompt over the music).
- spotify_playlist: add the playing song (or a named one) to one of your playlists, create a playlist, play your own
  playlist, list them, or save a song to Liked Songs. Names are matched loosely; a missing playlist is created only after
  you agree. Needs the playlist scopes, so tokens from before this feature must be renewed (RUNBOOK §4d).
- Needs Spotify Premium, a Spotify app (Development Mode) and a refresh token in SSM; the Lambda writes back rotated
  tokens. Parameters: SpotifyClientId (empty = off), SpotifyTokenParam, SpotifyDevice. Setup: RUNBOOK §4d.
- Login: `bash scripts/spotify-login.sh` in CloudShell (PKCE login, token goes straight into SSM, no copy/paste).

## Calling the agent
The invocation name is `agent` (interaction-model.json). Amazon's naming rules forbid one-word names for
published skills; this skill is never published, so try it, and if the console Build rejects it or Alexa keeps
mishearing it, use `my agent` and set the Lambda env `INVOCATION_NAME=my agent` (only used in the on-screen hint).
- One-shot: "Alexa, ask agent ..." / "Alexa, tell agent to ..." / "Alexa, open agent".
- Any phrase you like ("Alexa, continue with the agent", "Alexa, agent"): Alexa app → Routines → + → When: Voice
  → your phrase → Action: Custom → type `open agent` → Save. "Continue" is not an Alexa launch word, so this
  phrase only works through a routine.
- Staying in the agent: after each answer the mic stays open ~8 s, then `SESSION_LINGER_S` seconds of silence
  (default 0 = off, max 60; untested on a device, try 10), "Anything else?", and ~8 s more. During the silence and for ~20-30 s after the
  last prompt on an Echo Show, "Alexa, <request>" still goes to the agent without the name. Alexa has no
  permanent skill mode; the session always ends after a stretch of silence. Conversation history is kept across
  sessions, so "Alexa, open agent" picks the thread back up.
- After music starts the session closes on purpose, so Alexa does not talk over it.

## Step-by-step mode (recipes, how-tos)
Ask "walk me through ... step by step". The steps are saved (12 h), and each step stays on screen with the mic closed.
- Within ~30 s of a step: "Alexa, next" / "Alexa, repeat" / "Alexa, previous"
- Any time later: "Alexa, ask agent for the next step" (also "... repeat the step", "... previous step")
Next/previous/repeat are answered from the saved steps, without calling Claude, so they come back immediately.
Re-paste interaction-model.json and Build: it adds AMAZON.NextIntent / PreviousIntent / RepeatIntent.

## Workflow (push to main = deploy)
Code lives in GitHub (main). Every push to main that touches code deploys the stack through GitHub Actions
(.github/workflows/deploy.yml): load check, sam build, sam deploy, and, when interaction-model.json changed, upload of
the model to the Alexa skill with a model build. Pushes that only change .md files do not deploy.
- No AWS keys in GitHub. The job signs in with OIDC as the role gha-home-agent-deploy, which only this repo's main branch
  can assume. The single GitHub setting is the repository secret AWS_DEPLOY_ROLE_ARN.
- Account-specific settings stay out of git. The job reads them from SSM: /home-agent/deploy/samconfig-toml
  (skill ID, allowed user, model, ...) and /home-agent/deploy/automations-json. Because the repo and its run logs are
  public, every parameter value is masked in the log.
- One-time setup, in CloudShell: `bash scripts/ci-setup.sh` (role, SSM copies, read-only log reader, 30-day log retention).
  To change a parameter later: edit samconfig.toml in CloudShell, run `bash scripts/ci-setup.sh` again, then re-run the
  Deploy workflow (Actions -> Deploy -> Run workflow).
- One-time, for the model upload: `bash scripts/alexa-login.sh` in CloudShell (Login with Amazon; tokens go to SSM under
  /home-agent/alexa/). Without it the deploy still works and only warns that the model must be pasted and built by hand.
- Roll back: revert the commit and push, or Actions -> Deploy -> Run workflow with an older commit (not older than the
  commit that added the workflow).
- CloudShell still works as a fallback: `git pull && sam build && sam deploy`.
The Anthropic API key is NOT a stack parameter: it lives in the SSM SecureString /home-agent/anthropic-api-key, created once
before the first deploy (../RUNBOOK.md section 4). Avoid `sam deploy --guided` after the first deploy: it re-asks every parameter.

## Logs
Log group /aws/lambda/home-agent-agent. Besides `[llm]`, `[tool]`, `[cost]` and `[api]` lines there is:
- `[turn] {json}`: one line per Alexa request: type, intent, heard (what Alexa passed to the skill), said (what the skill
  answered), ms, session, and for SessionEndedRequest the reason and Alexa's own error. A request from a user who is not
  allowed logs the full userId, so it can be added to AllowedUserIds.
- `[job] {json}`: one line per agent run: question, answer, duration, error. Shows answers that came too late to be spoken.
Last turns: `aws logs filter-log-events --log-group-name /aws/lambda/home-agent-agent --filter-pattern '"[turn]"' --start-time $(($(date +%s) - 3600))000 --query 'events[].message' --output text`
Phrases Alexa never routed to the skill are not here; those are only in the Alexa app's voice history.
