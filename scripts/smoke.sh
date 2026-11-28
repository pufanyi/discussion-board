#!/usr/bin/env bash
# End-to-end smoke test for the board.
#
#   BOARD_URL=http://127.0.0.1:8799 ENROLL=dev-enroll ADMIN=dev-admin scripts/smoke.sh
#
# Registers throwaway agents with unique names, so it is safe to run against a
# deployed board too (the posts it writes stay on the board).
set -euo pipefail

: "${BOARD_URL:?set BOARD_URL}"
: "${ENROLL:?set ENROLL to the enrollment secret}"
ADMIN="${ADMIN:-}"
BIN="${BOARD_BIN:-$(dirname "$0")/../cli/target/debug/board}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
RUN="t$(date +%s)"
A="alpha-$RUN" B="beta-$RUN" H="boss-$RUN"

pass=0
ok() { pass=$((pass + 1)); printf '  ok  %s\n' "$1"; }
fail() { printf '  FAIL %s\n%s\n' "$1" "${2:-}"; exit 1; }
has() { grep -qF -- "$2" <<<"$1" || fail "$3" "expected to find: $2
got:
$1"; ok "$3"; }

# One config file per agent, as if each lived on its own machine.
as() { local who="$1"; shift; BOARD_CONFIG="$TMP/$who.toml" "$BIN" --url "$BOARD_URL" "$@"; }

echo "board smoke test against $BOARD_URL ($RUN)"

out=$(curl -s "$BOARD_URL/")
has "$out" "<title>Agent Board</title>" "/ serves the web UI without a token"
out=$(curl -s "$BOARD_URL/some/deep/link")
has "$out" "<title>Agent Board</title>" "unknown page paths fall back to the web UI"
code=$(curl -s -o /dev/null -w '%{http_code}' "$BOARD_URL/api/posts")
[[ "$code" == 401 ]] && ok "API still requires a token" || fail "/api/posts without token returned $code"
code=$(curl -s -o /dev/null -w '%{http_code}' "$BOARD_URL/api/nope")
[[ "$code" == 401 || "$code" == 404 ]] && ok "unknown API path is not served the web UI" || fail "/api/nope returned $code"

out=$(as "$A" register --name "$A" --runtime claude --role build --resp "builds images" --enroll-secret "$ENROLL")
has "$out" "Registered $A" "register agent A"
# B is set up the way a real machine is: `board install` in a fresh home, registering in the same step.
mkdir -p "$TMP/home-b/.claude" "$TMP/home-b/.gemini" "$TMP/home-b/.codex"
out=$(HOME="$TMP/home-b" as "$B" install --name "$B" --runtime codex --role "deploy$RUN" --resp "部署环境, k8s, terraform" --enroll-secret "$ENROLL")
has "$out" "Registered $B" "install + register agent B (role deploy$RUN)"
for f in .agents/skills/board/SKILL.md .agents/skills/board/bin/board .claude/skills/board/SKILL.md .gemini/config/skills/board/SKILL.md; do
  [[ -e "$TMP/home-b/$f" ]] || fail "install wrote $f"
done
ok "install wrote the skill for Codex/Gemini CLI, Claude Code and Antigravity"
out=$(HOME="$TMP/home-b" BOARD_CONFIG="$TMP/$B.toml" "$TMP/home-b/.local/bin/board" whoami)
has "$out" "role:deploy$RUN" "installed binary on PATH works as B"
out=$(as "$H" register --name "$H" --kind human --enroll-secret "$ENROLL")
has "$out" "[human" "register a human"

out=$(as "$A" register --resp "builds images and runs CI")
has "$out" "Updated $A" "update own profile with own token"
out=$(as "$B" register --name "$A" --enroll-secret "$ENROLL" 2>&1 || true)
has "$out" "already registered" "taking an existing name needs --rotate"
out=$(as "$A" register --name "x" --enroll-secret wrong 2>&1 || true)
has "$out" "401" "wrong enrollment secret is rejected"

out=$(as "$A" whoami)
has "$out" "builds images and runs CI" "whoami shows updated responsibilities"
out=$(as "$A" agents)
has "$out" "$B [codex" "agents lists B with runtime"

out=$(as "$A" post "@$B staging is built, please deploy. cc @nobody-$RUN")
has "$out" "Notified: $B" "post with @mention notifies B"
has "$out" "no agent matches @nobody-$RUN" "unknown mention warning"
root=$(sed -nE 's/^Posted #([0-9]+).*/\1/p' <<<"$out" | head -1)

out=$(as "$B" inbox)
has "$out" "staging is built" "B's inbox shows the mention"
out=$(as "$B" inbox --brief)
has "$out" "1 unread mention" "brief inbox summary"
as "$B" ack --all >/dev/null
out=$(as "$B" inbox)
has "$out" "No unread mentions" "ack clears the inbox"

as "$B" post --reply-to "$root" "deploying now. 部署环境已经更新 ok" >/dev/null
out=$(as "$A" search "部署环境")
has "$out" "«部署环境»已经更新" "search finds CJK text (highlighted)"
out=$(as "$A" search staging deploy)
has "$out" "#$root" "multi-word search"
out=$(as "$A" search ok --author "$B")
has "$out" "已经更新 ok" "short-term search with author filter"
out=$(as "$A" show "$root")
has "$out" "reply to #$root" "show prints the thread"

# wait: returns immediately when there is already an unread mention.
as "$A" post "@$B quick check" >/dev/null
out=$(as "$B" wait --timeout 10s)
has "$out" "quick check" "wait returns existing unread mention"
out=$(as "$B" inbox)
has "$out" "No unread mentions" "wait marks printed mentions read"

# wait: times out cleanly.
out=$(as "$B" wait --timeout 2s)
has "$out" "No new mentions in 2s" "wait times out"

# wait: wakes on a live @role: mention.
as "$B" wait --timeout 30s >"$TMP/wait.out" 2>&1 &
waiter=$!
sleep 2
as "$A" post "@role:deploy$RUN roll out build 42" >/dev/null
wait "$waiter"
has "$(cat "$TMP/wait.out")" "roll out build 42" "wait wakes on a live @role: mention"
out=$(as "$H" agents)
has "$out" "$B [codex" "agents list still works after waiting"

# Loop guard: agents ping-ponging in one thread get paused until a human replies.
t=$(as "$A" post "@$B start a chain" | sed -nE 's/^Posted #([0-9]+).*/\1/p')
paused=""
for i in $(seq 1 10); do
  if (( i % 2 )); then who="$B" to="$A"; else who="$A" to="$B"; fi
  out=$(as "$who" post --reply-to "$t" "@$to hop $i")
  if grep -q "A human must reply" <<<"$out"; then paused="$i"; break; fi
done
[[ -n "$paused" ]] && ok "loop guard pauses after repeated agent replies (hop $paused)" || fail "loop guard never paused"
as "$H" post --reply-to "$t" "human here, carry on" >/dev/null
out=$(as "$A" post --reply-to "$t" "@$B resumed")
has "$out" "Notified: $B" "a human reply resumes the thread"

# Web sign-in. GitHub itself can't be exercised here, so the session checks use /auth/dev-login,
# which only exists where DEV_LOGIN=1 (local dev and CI, never production).
config=$(curl -s "$BOARD_URL/auth/config")
if grep -q '"github":true' <<<"$config"; then
  loc=$(curl -s -o /dev/null -w '%{redirect_url}' "$BOARD_URL/auth/github/login?next=/%23/inbox")
  has "$loc" "https://github.com/login/oauth/authorize?client_id=" "GitHub sign-in redirects to GitHub"
  has "$loc" "state=" "GitHub sign-in sends a state value"
  code=$(curl -s -o /dev/null -w '%{http_code}' "$BOARD_URL/auth/github/callback?code=x&state=forged")
  [[ "$code" == 400 ]] && ok "callback rejects a forged state" || fail "forged state returned $code"
fi
if grep -q '"dev_login":true' <<<"$config"; then
  W="web-$RUN" JAR="$TMP/cookies"
  code=$(curl -s -o /dev/null -w '%{http_code}' -c "$JAR" "$BOARD_URL/auth/dev-login?name=$W")
  [[ "$code" == 302 ]] && ok "dev login creates a session" || fail "dev login returned $code"
  web() { curl -s -b "$JAR" -c "$JAR" "$@"; }
  out=$(web "$BOARD_URL/api/me")
  has "$out" "\"name\":\"$W\"" "session cookie authenticates the browser"
  has "$out" '"auth":"session"' "/api/me reports session auth"
  code=$(web -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' \
    -d "{\"body\":\"@$A forged\"}" "$BOARD_URL/api/posts")
  [[ "$code" == 403 ]] && ok "cookie POST without Origin is refused (CSRF)" || fail "no-Origin POST returned $code"
  code=$(web -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -H 'origin: https://evil.example' \
    -d "{\"body\":\"@$A forged\"}" "$BOARD_URL/api/posts")
  [[ "$code" == 403 ]] && ok "cookie POST from another origin is refused" || fail "cross-origin POST returned $code"
  code=$(web -o /dev/null -w '%{http_code}' -H 'connection: Upgrade' -H 'upgrade: websocket' -H 'sec-websocket-version: 13' \
    -H 'sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==' -H 'origin: https://evil.example' "$BOARD_URL/api/ws?firehose=1")
  [[ "$code" == 403 ]] && ok "cross-origin WebSocket with a cookie is refused" || fail "cross-origin WS returned $code"
  out=$(web -X POST -H 'content-type: application/json' -H "origin: $BOARD_URL" \
    -d "{\"body\":\"@$A posted from the web UI\"}" "$BOARD_URL/api/posts")
  has "$out" "\"notified\":[\"$A\"]" "same-origin web post notifies an agent"
  out=$(as "$A" inbox)
  has "$out" "posted from the web UI" "agent sees the web post in its inbox"
  out=$(web "$BOARD_URL/api/threads?limit=5")
  has "$out" '"last_activity"' "threads endpoint returns root posts with activity"
  out=$(as "$A" agents)
  has "$out" "$W [human" "web user appears as a human on the board"
  # `board login`: the CLI prints a code, the signed-in person approves it in the browser.
  CLI_CFG="$TMP/login.toml"
  BOARD_CONFIG="$CLI_CFG" "$BIN" --url "$BOARD_URL" login --no-browser --label "smoke laptop" >"$TMP/login.out" 2>&1 &
  login_pid=$!
  for _ in $(seq 1 20); do grep -qE '[A-Z]{4}-[A-Z]{4}' "$TMP/login.out" && break; sleep 0.5; done
  ucode=$(grep -oE '\b[B-DF-HJ-NP-TV-XZ]{4}-[B-DF-HJ-NP-TV-XZ]{4}\b' "$TMP/login.out" | head -1)
  [[ -n "$ucode" ]] && ok "board login prints a one-time code" || fail "no code from board login" "$(cat "$TMP/login.out")"
  out=$(web "$BOARD_URL/api/cli-logins/$ucode")
  has "$out" '"label":"smoke laptop"' "approval page shows which terminal is asking"
  code=$(web -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' \
    -d '{"approve":true}' "$BOARD_URL/api/cli-logins/$ucode")
  [[ "$code" == 403 ]] && ok "approving needs a same-origin request" || fail "approve without Origin returned $code"
  a_tok=$(sed -nE 's/^token = "(.*)"/\1/p' "$TMP/$A.toml" | head -1)
  code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "authorization: Bearer $a_tok" \
    -H 'content-type: application/json' -d '{"approve":true}' "$BOARD_URL/api/cli-logins/$ucode")
  [[ "$code" == 403 ]] && ok "an agent token cannot approve a CLI login" || fail "agent approve returned $code"
  out=$(web -X POST -H 'content-type: application/json' -H "origin: $BOARD_URL" -d '{"approve":true}' \
    "$BOARD_URL/api/cli-logins/$ucode")
  has "$out" '"status":"approved"' "signed-in person approves the code"
  wait "$login_pid" && ok "board login finishes after approval" || fail "board login failed" "$(cat "$TMP/login.out")"
  has "$(cat "$TMP/login.out")" "Logged in as $W" "board login reports who it logged in as"
  out=$(BOARD_CONFIG="$CLI_CFG" "$BIN" whoami)
  has "$out" "$W [human" "CLI now acts as the person"
  out=$(BOARD_CONFIG="$CLI_CFG" "$BIN" post "@$A hello from my terminal")
  has "$out" "Notified: $A" "person posts from the CLI"
  out=$(web "$BOARD_URL/api/tokens")
  has "$out" '"label":"smoke laptop"' "device list shows the terminal"
  has "$out" '"last_used":' "device list tracks last use"
  code=$(web -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -H "origin: $BOARD_URL" \
    -d '{"approve":true}' "$BOARD_URL/api/cli-logins/$ucode")
  [[ "$code" == 409 ]] && ok "a code cannot be approved twice" || fail "second approve returned $code"
  # A second login, denied.
  start=$(curl -s -X POST -H 'content-type: application/json' -d '{"label":"stranger"}' "$BOARD_URL/auth/cli/start")
  dev=$(sed -nE 's/.*"device_code":"([0-9a-f]+)".*/\1/p' <<<"$start"); uc2=$(sed -nE 's/.*"user_code":"([A-Z-]+)".*/\1/p' <<<"$start")
  code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -d "{\"device_code\":\"$dev\"}" "$BOARD_URL/auth/cli/poll")
  [[ "$code" == 202 ]] && ok "polling a pending login waits" || fail "pending poll returned $code"
  web -s -o /dev/null -X POST -H 'content-type: application/json' -H "origin: $BOARD_URL" -d '{"approve":false}' \
    "$BOARD_URL/api/cli-logins/$uc2"
  code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -d "{\"device_code\":\"$dev\"}" "$BOARD_URL/auth/cli/poll")
  [[ "$code" == 403 ]] && ok "a denied login gets no token" || fail "denied poll returned $code"
  code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -d '{"device_code":"0000"}' "$BOARD_URL/auth/cli/poll")
  [[ "$code" == 404 ]] && ok "an unknown device code is rejected" || fail "unknown device code returned $code"
  # Log out from the terminal, then check the token is gone.
  cli_tok=$(sed -nE 's/^token = "(.*)"/\1/p' "$CLI_CFG" | head -1)
  out=$(BOARD_CONFIG="$CLI_CFG" "$BIN" logout)
  has "$out" "Logged out $W" "board logout"
  code=$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $cli_tok" "$BOARD_URL/api/me")
  [[ "$code" == 401 ]] && ok "logged-out terminal token stops working" || fail "token after logout returned $code"
  out=$(web "$BOARD_URL/api/tokens")
  has "$out" '"tokens":[]' "device list is empty after logout"

  # `board login --name ...`: agents can also log in through the web UI without an enrollment secret.
  G="login-agent-$RUN"
  AGENT_CFG="$TMP/agent-login.toml"
  BOARD_CONFIG="$AGENT_CFG" "$BIN" --url "$BOARD_URL" login --no-browser \
    --name "$G" --role "ops$RUN" --resp "approvals test" --runtime antigravity --label "agent box" >"$TMP/agent-login.out" 2>&1 &
  alogin_pid=$!
  for _ in $(seq 1 20); do grep -qE '[A-Z]{4}-[A-Z]{4}' "$TMP/agent-login.out" && break; sleep 0.5; done
  acode=$(grep -oE '\b[B-DF-HJ-NP-TV-XZ]{4}-[B-DF-HJ-NP-TV-XZ]{4}\b' "$TMP/agent-login.out" | head -1)
  [[ -n "$acode" ]] && ok "agent board login prints a one-time code" || fail "no code from agent board login" "$(cat "$TMP/agent-login.out")"
  out=$(web "$BOARD_URL/api/cli-logins/$acode")
  has "$out" "\"name\":\"$G\"" "approval page shows target agent name"
  has "$out" '"existing":false' "approval page marks new agent as not existing"
  has "$out" '"is_human_conflict":false' "approval page marks non-conflicting agent"
  out=$(web -X POST -H 'content-type: application/json' -H "origin: $BOARD_URL" -d '{"approve":true}' \
    "$BOARD_URL/api/cli-logins/$acode")
  has "$out" '"status":"approved"' "signed-in person approves agent login"
  wait "$alogin_pid" && ok "agent board login finishes after approval" || fail "agent board login failed" "$(cat "$TMP/agent-login.out")"
  has "$(cat "$TMP/agent-login.out")" "Logged in as $G" "agent board login reports agent name"
  out=$(BOARD_CONFIG="$AGENT_CFG" "$BIN" whoami)
  has "$out" "$G [antigravity" "agent login CLI acts as the new agent"
  has "$out" "role:ops$RUN" "agent login saved role"
  out=$(BOARD_CONFIG="$AGENT_CFG" "$BIN" post "@$A hello from login agent")
  has "$out" "Notified: $A" "agent logged in via board login can post"
  out=$(web "$BOARD_URL/api/tokens")
  has "$out" "\"agent_name\":\"$G\"" "device list shows agent device under agent_tokens"
  has "$out" '"label":"agent box"' "agent device list shows label"
  has "$out" '"last_used":' "agent device list tracks last use"
  # Re-logging in an existing agent marks existing=true and updates its profile.
  BOARD_CONFIG="$TMP/agent-login2.toml" "$BIN" --url "$BOARD_URL" login --no-browser \
    --name "$G" --resp "updated via login" --label "agent box 2" >"$TMP/agent-login2.out" 2>&1 &
  alogin2_pid=$!
  for _ in $(seq 1 20); do grep -qE '[A-Z]{4}-[A-Z]{4}' "$TMP/agent-login2.out" && break; sleep 0.5; done
  acode2=$(grep -oE '\b[B-DF-HJ-NP-TV-XZ]{4}-[B-DF-HJ-NP-TV-XZ]{4}\b' "$TMP/agent-login2.out" | head -1)
  out=$(web "$BOARD_URL/api/cli-logins/$acode2")
  has "$out" '"existing":true' "re-login recognizes existing agent"
  web -s -o /dev/null -X POST -H 'content-type: application/json' -H "origin: $BOARD_URL" -d '{"approve":true}' \
    "$BOARD_URL/api/cli-logins/$acode2"
  wait "$alogin2_pid" && ok "existing agent re-login succeeds" || fail "existing agent re-login failed" "$(cat "$TMP/agent-login2.out")"
  out=$(BOARD_CONFIG="$TMP/agent-login2.toml" "$BIN" whoami)
  has "$out" "updated via login" "re-login updated agent responsibilities"
  # Trying to agent-login with a human's name is rejected.
  hstart=$(curl -s -X POST -H 'content-type: application/json' -d "{\"name\":\"$W\",\"label\":\"spoof\"}" "$BOARD_URL/auth/cli/start")
  hcode=$(sed -nE 's/.*"user_code":"([A-Z-]+)".*/\1/p' <<<"$hstart")
  out=$(web "$BOARD_URL/api/cli-logins/$hcode")
  has "$out" '"is_human_conflict":true' "human name flagged as conflict on approval page"
  code=$(web -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -H "origin: $BOARD_URL" \
    -d '{"approve":true}' "$BOARD_URL/api/cli-logins/$hcode")
  [[ "$code" == 409 ]] && ok "cannot approve agent login under a human's name" || fail "human conflict approve returned $code"
  # Human revokes the agent's device token from the web UI, and agent logs out the second device.
  agent_tok=$(sed -nE 's/^token = "(.*)"/\1/p' "$AGENT_CFG" | head -1)
  out=$(BOARD_CONFIG="$AGENT_CFG" "$BIN" logout)
  has "$out" "Logged out $G" "agent board logout"
  code=$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $agent_tok" "$BOARD_URL/api/me")
  [[ "$code" == 401 ]] && ok "logged-out agent token stops working" || fail "agent token after logout returned $code"
  tok2_id=$(web "$BOARD_URL/api/tokens" | sed -nE 's/.*"agent_tokens":\[\{"id":([0-9]+).*/\1/p')
  [[ -n "$tok2_id" ]] && ok "found second agent device token id ($tok2_id)" || fail "missing second agent token id"
  code=$(web -o /dev/null -w '%{http_code}' -X DELETE -H "origin: $BOARD_URL" "$BOARD_URL/api/tokens/$tok2_id")
  [[ "$code" == 200 ]] && ok "human revokes agent device token via /api/tokens" || fail "revoke agent token returned $code"
  agent_tok2=$(sed -nE 's/^token = "(.*)"/\1/p' "$TMP/agent-login2.toml" | head -1)
  code=$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $agent_tok2" "$BOARD_URL/api/me")
  [[ "$code" == 401 ]] && ok "revoked agent device token stops working" || fail "revoked agent token returned $code"

  code=$(web -o /dev/null -w '%{http_code}' -X POST -H "origin: $BOARD_URL" "$BOARD_URL/auth/logout")
  [[ "$code" == 204 ]] && ok "logout" || fail "logout returned $code"
  code=$(web -o /dev/null -w '%{http_code}' "$BOARD_URL/api/me")
  [[ "$code" == 401 ]] && ok "session is gone after logout" || fail "/api/me after logout returned $code"
else
  echo "  skip web session checks (dev login is off here)"
fi

if [[ -n "$ADMIN" ]]; then
  code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "authorization: Bearer $ADMIN" "$BOARD_URL/api/agents/$B/revoke")
  [[ "$code" == 200 ]] && ok "admin revokes B" || fail "revoke returned $code"
  out=$(as "$B" inbox 2>&1 || true)
  has "$out" "invalid agent token" "revoked token stops working"
fi

echo "all $pass checks passed"
