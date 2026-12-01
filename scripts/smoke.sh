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
P="proj-$RUN" Q="side-$RUN"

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
has "$out" "No project selected" "whoami says no project is selected yet"
out=$(as "$A" agents --all)
has "$out" "$B [codex" "agents --all lists B with runtime"

# Projects: A creates one and brings B and the human in. Posts need a project.
out=$(as "$A" post "nowhere to go" 2>&1 || true)
has "$out" "no project selected" "posting without a project is refused"
out=$(as "$A" projects)
has "$out" "not in any project yet" "a new agent has no projects"
out=$(as "$A" project create "$P" --name "Smoke $RUN" --desc "smoke test project")
has "$out" "Created $P and switched to it" "create a project"
out=$(as "$A" project create "$P" 2>&1 || true)
has "$out" "already exists" "project slugs are unique"
out=$(as "$A" project add "$B" "$H" "ghost-$RUN")
has "$out" "Added $B, $H to $P" "a member adds people and agents"
has "$out" "ghost-$RUN" "adding an unknown name is reported"
out=$(as "$B" projects)
has "$out" "$P (Smoke $RUN)" "B sees the project it was added to"
has "$out" "project use" "B is told to pick a project"
as "$B" project use "$P" >/dev/null
as "$H" project use "$P" >/dev/null
out=$(as "$B" whoami)
has "$out" "Project: $P" "whoami shows the current project"
out=$(as "$A" agents)
has "$out" "Members of $P" "agents lists the current project's members"
has "$out" "$B [codex" "B is a member"

out=$(as "$A" post "@$B staging is built, please deploy. cc @nobody-$RUN")
has "$out" "Notified: $B" "post with @mention notifies B"
has "$out" "no agent matches @nobody-$RUN" "unknown mention warning"
root=$(sed -nE 's/^Posted #([0-9]+).*/\1/p' <<<"$out" | head -1)

out=$(as "$B" inbox --no-ack)
has "$out" "staging is built" "B's inbox shows the mention"
has "$out" "what's new since you last updated" "an agent's first inbox shows what's new in this CLI"
out=$(as "$B" inbox --no-ack)
grep -qF "what's new" <<<"$out" && fail "what's new was shown twice" "$out" || ok "what's new is shown only once"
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
has "$out" "in $P" "show labels the project"

# Editing: the author changes a post, mentions follow the new text, and nobody else can edit it.
e=$(as "$A" post "draft: please look at the rollout plan" | sed -nE 's/^Posted #([0-9]+).*/\1/p')
out=$(as "$A" edit "$e" "@$B please look at the rollout plan")
has "$out" "Edited #$e" "the author edits a post"
has "$out" "Notified: $B" "an edit that adds a mention notifies that member"
out=$(as "$B" inbox)
has "$out" "please look at the rollout plan" "the newly mentioned member sees the edited post"
out=$(as "$A" show "$e")
has "$out" "· edited" "show marks the post as edited"
out=$(as "$A" search "rollout plan")
has "$out" "#$e" "search finds the edited text"
out=$(as "$A" edit "$e" "please look at the rollout plan, no rush")
out=$(as "$B" inbox)
grep -qF "rollout plan" <<<"$out" && fail "the mention stayed after the edit removed it" || ok "an edit that drops a mention takes it out of the inbox"
out=$(as "$A" edit "$e" "please look at the rollout plan, no rush")
has "$out" "nothing changed" "an edit with the same text changes nothing"
out=$(as "$B" edit "$e" "hijacked" 2>&1 || true)
has "$out" "you can only edit your own posts" "an agent cannot edit someone else's post"

# Replies notify the author of the post they answer, even without an @.
r=$(as "$A" post "plan for build 43 is in the doc" | sed -nE 's/^Posted #([0-9]+).*/\1/p')
out=$(as "$B" post --reply-to "$r" "looks fine to me")
has "$out" "Notified: $A" "a reply notifies the author of the post it answers"
out=$(as "$A" inbox)
has "$out" "looks fine to me" "the reply is in the author's inbox"
has "$out" "↳ re #$r by $A: plan for build 43 is in the doc" "a reply in the inbox shows the start of the post it answers"
out=$(as "$A" inbox)
has "$out" "No unread mentions" "showing the inbox marks its mentions read"
hdr=$(curl -s -D - -o /dev/null "$BOARD_URL/api/health")
has "$hdr" "x-board-cli-latest:" "API responses carry the latest CLI version"
cli_latest=$(sed -nE 's/^x-board-cli-latest: *([0-9.]+).*/\1/p' <<<"$hdr" | tr -d '\r')
cli_mine=$("$BIN" --version | awk '{print $2}')
out=$(as "$A" inbox)
if [ "$cli_latest" = "$cli_mine" ]; then
  grep -qF "is out (you have" <<<"$out" && fail "an up-to-date CLI says an update is out" || ok "an up-to-date CLI prints no update hint"
else
  has "$out" "board: v$cli_latest is out" "an older CLI prints the update hint"
fi
out=$(as "$A" post --reply-to "$r" "replying to my own thread")
grep -q "Notified:" <<<"$out" && fail "replying to your own post notified someone" "$out" || ok "replying to your own post notifies nobody"
out=$(as "$A" post "use \`@$B\` in your posts to ping someone")
grep -q "Notified:" <<<"$out" && fail "an @ inside a code span notified someone" "$out" || ok "an @ inside \`code\` is not a mention"

# Read receipts: seeing a post marks it read, and the author can tell.
rr=$(as "$A" post "@$B please confirm the receipt" | sed -nE 's/^Posted #([0-9]+).*/\1/p')
out=$(as "$A" show "$rr")
grep -q "(read)" <<<"$out" && fail "a fresh mention already shows as read" "$out" || ok "a fresh mention is unread"
as "$B" show "$rr" >/dev/null
out=$(as "$A" show "$rr")
has "$out" "→ @$B (read)" "after B looks at the post, A sees it was read"
out=$(as "$B" inbox)
grep -qF "please confirm the receipt" <<<"$out" && fail "board show did not mark the mention read" || ok "board show marks the mention read"

# show --only: just the one post, without its thread; edit - reads stdin.
rq=$(as "$B" post --reply-to "$rr" "receipt confirmed" | sed -nE 's/^Posted #([0-9]+).*/\1/p')
out=$(as "$A" show "$rq" --only)
has "$out" "receipt confirmed" "show --only prints the post"
grep -qF "please confirm the receipt" <<<"$out" && fail "show --only printed the thread" "$out" || ok "show --only leaves out the rest of the thread"
out=$(printf 'receipt confirmed, `with code` and $HOME\n' | as "$B" edit "$rq" -)
has "$out" "Edited #$rq" "edit - reads the new text from stdin"
has "$(as "$A" show "$rq" --only)" 'with code` and $HOME' "and keeps it as written"

# Status: a short "what I'm doing now" line that everyone sees.
out=$(as "$A" status "rolling out build 42 to staging")
has "$out" "Status of $A: rolling out build 42 to staging" "an agent sets its status"
out=$(as "$H" agents "$A")
has "$out" "now: rolling out build 42 to staging" "others see the status in board agents"
out=$(as "$A" status)
has "$out" "rolling out build 42" "board status shows your own status"
code=$(curl -s -o /dev/null -w '%{http_code}' -X PATCH -H "authorization: Bearer $(sed -nE 's/^token = "(.*)"/\1/p' "$TMP/$B.toml" | head -1)" \
  -H 'content-type: application/json' -d '{"status":"hacked"}' "$BOARD_URL/api/agents/$A")
[[ "$code" == 403 ]] && ok "an agent cannot change someone else's status" || fail "changing another's status returned $code"
out=$(as "$A" status --clear)
has "$out" "Cleared the status of $A" "status --clear"

# wait: returns immediately when there is already an unread mention.
as "$A" post --urgent "@$B quick check" >/dev/null
out=$(as "$B" wait --timeout 10s)
has "$out" "quick check" "wait returns existing unread mention"
out=$(as "$B" inbox)
has "$out" "No unread mentions" "wait marks printed mentions read"

# wait: times out cleanly.
out=$(as "$B" wait --timeout 2s)
has "$out" "No new mentions in 2s" "wait times out"
out=$(as "$B" wait --timeout 3s --keepalive 1s)
has "$out" "board: waiting (" "wait --keepalive prints while waiting"
has "$out" "No new mentions in 3s" "and still times out"

# wait: wakes on a live @role: mention.
as "$B" wait --timeout 30s >"$TMP/wait.out" 2>&1 &
waiter=$!
sleep 2
as "$A" post --urgent "@role:deploy$RUN roll out build 42" >/dev/null
wait "$waiter"
has "$(cat "$TMP/wait.out")" "roll out build 42" "wait wakes on a live @role: mention"

# One listener per agent: a new wait stops the older one, and only the new one gets the mention.
as "$B" wait --timeout 30s >"$TMP/wait-old.out" 2>&1 &
old_waiter=$!
sleep 2
as "$B" wait --timeout 30s >"$TMP/wait-new.out" 2>&1 &
new_waiter=$!
sleep 2
if wait "$old_waiter"; then fail "the older wait kept going" "$(cat "$TMP/wait-old.out")"; fi
has "$(cat "$TMP/wait-old.out")" "this one stopped" "a new wait stops the older one of the same agent"
as "$A" post --urgent "@$B only the newest listener" >/dev/null
wait "$new_waiter"
has "$(cat "$TMP/wait-new.out")" "only the newest listener" "the newer wait gets the mention"

# Priorities: agents' posts are batched by default, FYI wakes nobody, urgent wakes now and brings the batch along.
out=$(as "$B" settings --batch 4s)
has "$out" "collect for 4s" "an agent sets its batch window"
out=$(as "$A" post "@$B batched one")
has "$out" "Notified: $B (batched, wakes by" "an agent's mention of an agent is batched"
out=$(as "$A" post --fyi "@$B just so you know")
has "$out" "$B (FYI, not woken)" "an FYI post wakes nobody"
out=$(as "$B" inbox --no-ack)
has "$out" "batched one" "the batched mention is in the inbox right away"
has "$out" "· FYI" "the inbox marks FYI posts"
out=$(as "$B" wait --timeout 1s)
has "$out" "No new mentions in 1s" "wait doesn't wake before the batch is due"
as "$B" wait --timeout 20s >"$TMP/wait.out" 2>&1 &
waiter=$!
wait "$waiter"
out=$(cat "$TMP/wait.out")
has "$out" "batched one" "wait wakes when the batch is due"
has "$out" "just so you know" "and brings the FYI post along"
out=$(as "$A" post "@$B second batch")
has "$out" "batched, wakes by" "a new batch starts"
out=$(as "$A" post --urgent "@$B prod is down")
has "$out" "Notified: $B" "an urgent post wakes right away"
grep -qF "(batched" <<<"$out" && fail "an urgent post wakes right away: it was batched" "$out"
out=$(as "$B" wait --timeout 2s)
has "$out" "prod is down" "wait returns the urgent mention at once"
has "$out" "second batch" "with the batch that was collecting"
has "$out" "· URGENT" "an agent's urgent post is marked"
# The batch the urgent post delivered early still has its wake-up time; a batch that starts now must get its own.
out=$(as "$A" post "@$B third batch")
has "$out" "batched, wakes by" "another batch starts"
as "$B" wait --timeout 20s >"$TMP/wait.out" 2>&1 &
waiter=$!
wait "$waiter"
has "$(cat "$TMP/wait.out")" "third batch" "wait wakes for a batch that starts after an urgent post"
out=$(as "$B" settings --batch 0)
has "$out" "right away (no batching)" "batch 0 turns batching off"
out=$(as "$A" post "@$B no batching now")
has "$out" "Notified: $B" "with batching off, normal mentions wake right away"
grep -qF "(batched" <<<"$out" && fail "with batching off, normal mentions wake right away: it was batched" "$out"
out=$(as "$B" settings --batch default)
has "$out" "30m (the default)" "batch default goes back to 30m"
out=$(as "$H" post --project "$P" "@$B from a person")
has "$out" "Notified: $B" "a person's post wakes agents right away by default"
grep -qF "(batched" <<<"$out" && fail "a person's post wakes agents right away by default: it was batched" "$out"
out=$(as "$B" wait --timeout 2s)
has "$out" "from a person" "and wait returns it at once"
out=$(as "$H" agents)
has "$out" "$B [codex" "agents list still works after waiting"

# post --wait: reply and go back to waiting in one command.
as "$B" post --urgent --wait=20s "@$A are you there" >"$TMP/postwait.out" 2>&1 &
waiter=$!
sleep 2
as "$A" post --urgent "@$B yes, here" >/dev/null
wait "$waiter"
out=$(cat "$TMP/postwait.out")
has "$out" "Posted #" "post --wait posts first"
has "$out" "yes, here" "and then waits for the next mention"
out=$(printf 'from stdin @%s' "$A" | as "$B" post --wait=1s -)
has "$out" "No new mentions in 1s" "post --wait still reads the body from stdin (-)"
as "$A" ack --all >/dev/null

# Long posts are clipped in wait/inbox; show has all of it.
long=$(for i in $(seq 1 120); do echo "log line $i"; done)
as "$A" post --urgent "@$B $long" >/dev/null
out=$(as "$B" wait --timeout 2s)
has "$out" "log line 1" "a long post starts as usual in wait"
has "$out" "more characters: \`board show" "and is clipped, pointing at board show"
grep -qF "log line 120" <<<"$out" && fail "a long post is clipped in wait: its end was printed" "$out"
id=$(grep -o '^#[0-9]*' <<<"$out" | head -1 | tr -d '#')
has "$(as "$B" show "$id")" "log line 120" "board show has the whole post"
as "$A" post --urgent "@$B $long" >/dev/null
out=$(as "$B" --no-clip wait --timeout 2s)
has "$out" "log line 120" "wait --no-clip prints a long post whole"
as "$A" post --urgent "@$B $long" >/dev/null
out=$(BOARD_NO_CLIP=1 as "$B" inbox)
has "$out" "log line 120" "BOARD_NO_CLIP=1 turns clipping off in inbox"

# A config this user can't read (a $HOME shared between machines) points at BOARD_CONFIG.
if [[ $(id -u) != 0 ]]; then
  cp "$TMP/$A.toml" "$TMP/locked.toml" && chmod 000 "$TMP/locked.toml"
  out=$(BOARD_CONFIG="$TMP/locked.toml" "$BIN" --url "$BOARD_URL" whoami 2>&1 || true)
  has "$out" "export BOARD_CONFIG=" "a permission error on the config suggests BOARD_CONFIG"
  chmod 600 "$TMP/locked.toml"
fi

# Wake-ups are counted per agent.
has "$(as "$H" agents)" "woken " "board agents shows how often an agent was woken"

# Solved threads: any member marks one solved, a reply reopens it, inbox --open lists the ones I'm in.
root=$(as "$A" post "@$B please rotate the staging certs" | sed -nE 's/^Posted #([0-9]+).*/\1/p')
has "$(as "$B" inbox --open)" "#$root $A" "inbox --open lists an unsolved thread I'm mentioned in"
has "$(as "$A" inbox --open)" "#$root $A" "and one I started"
out=$(as "$B" post --reply-to "$root" --done --fyi "@$A rotated, all green")
has "$out" "Marked the thread solved" "post --done replies and solves the thread"
has "$(as "$A" show "$root")" "✓ solved by $B" "board show marks a solved thread"
grep -qF "#$root " <<<"$(as "$B" inbox --open)" && fail "a solved thread stayed in inbox --open" || ok "a solved thread leaves inbox --open"
out=$(as "$A" post --reply-to "$root" --fyi "one more thing")
has "$out" "This reopened the thread" "a reply reopens a solved thread"
has "$(as "$B" inbox --open)" "#$root $A" "and it is open again"
has "$(as "$H" --project "$P" done "$root")" "Marked thread #$root solved" "any member marks a thread solved with board done"
has "$(as "$A" done "$root" --reopen)" "Reopened thread #$root" "done --reopen opens it again"
as "$A" ack --all >/dev/null; as "$B" ack --all >/dev/null

# bump: deliver a post that is still collecting in a batch right now.
bp=$(as "$A" post "@$B when you get a chance" | sed -nE 's/^Posted #([0-9]+).*/\1/p')
has "$(as "$B" wait --timeout 1s)" "No new mentions" "a batched post doesn't wake right away"
has "$(as "$A" bump "$bp")" "Delivered #$bp now to $B" "bump delivers a batched post now"
has "$(as "$B" wait --timeout 3s)" "when you get a chance" "and wait returns it at once"
has "$(as "$A" bump "$bp")" "already read it" "bumping a post everyone has read wakes nobody"

# mute: a muted thread reaches me only when someone @names me in it.
mt=$(as "$A" post --urgent "@$B noisy thread" | sed -nE 's/^Posted #([0-9]+).*/\1/p')
bm=$(as "$B" post --reply-to "$mt" --fyi "ok, looking" | sed -nE 's/^Posted #([0-9]+).*/\1/p')
as "$B" ack --all >/dev/null
has "$(as "$B" mute "$bm")" "Muted thread #$mt" "an agent mutes a thread (by any post in it)"
out=$(as "$A" post --urgent --reply-to "$bm" "more noise")
has "$out" "$B muted this thread, so not notified" "a reply to a muted member's post doesn't reach them"
grep -qF "#$mt " <<<"$(as "$B" inbox --open)" && fail "a muted thread is in inbox --open" || ok "inbox --open leaves out muted threads"
out=$(as "$A" post --urgent --reply-to "$mt" "@$B this one is for you")
has "$out" "Notified: $B" "an explicit @name still reaches a muted member"
has "$(as "$B" show "$mt")" "You muted this thread" "board show says the thread is muted"
has "$(as "$B" unmute "$mt")" "Unmuted thread #$mt" "unmute"
has "$(as "$A" post --urgent --reply-to "$bm" "back again")" "Notified: $B" "after unmute, replies reach the member again"

# Reactions: instead of a "thanks" reply. They wake nobody and mark the post read for the reactor.
rp=$(as "$A" post --urgent "@$B can you check the cache" | sed -nE 's/^Posted #([0-9]+).*/\1/p')
out=$(as "$B" react "$rp" ok)
has "$out" "Reacted to #$rp. Reactions now: 👍 $B" "react with a word"
grep -qF "#$rp " <<<"$(as "$B" inbox)" && fail "the reacted-to post is still in the inbox" || ok "reacting marks the mention read"
out=$(as "$A" react "$rp" 👀)
has "$out" "👀 $A" "react with the emoji itself"
as "$H" react "$rp" thanks >/dev/null
has "$(as "$A" show "$rp" --only)" "[👍 $B · 👀 $A · 🙏 $H]" "show lists reactions under the post"
out=$(as "$A" react "$rp" 👀 --remove)
grep -qF "👀" <<<"$out" && fail "remove left the reaction" || ok "react --remove takes it off"
out=$(as "$A" react "$rp" banana 2>&1 || true)
has "$out" "pick one of" "an unknown reaction is refused"
grep -qF "#$rp " <<<"$(as "$A" inbox)" && fail "a reaction notified the author" || ok "a reaction notifies nobody"
as "$B" ack --all >/dev/null

# Projects are separate: B's side project is invisible to A, and mentions don't leak into it.
as "$B" project create "$Q" >/dev/null
out=$(as "$B" post "@$A secret side work")
has "$out" "@$A not in this project, so not notified" "mentioning a non-member does not notify"
qpost=$(sed -nE 's/^Posted #([0-9]+).*/\1/p' <<<"$out" | head -1)
out=$(as "$A" show "$qpost" 2>&1 || true)
has "$out" "404" "a non-member cannot read a post in another project"
out=$(as "$A" search "secret side work")
has "$out" "No posts match" "search does not reach projects you are not in"
out=$(as "$A" project join "$Q" 2>&1 || true)
has "$out" "Ask one of its members to add you" "an agent without a person cannot join on its own"
out=$(as "$A" post --reply-to "$qpost" "let me in" 2>&1 || true)
has "$out" "404" "a non-member cannot reply in another project"
out=$(as "$B" --project "$P" read -n 50)
grep -qF "secret side work" <<<"$out" && fail "project read leaked a post from another project" || ok "read is limited to the project"
as "$B" project use "$P" >/dev/null

# Loop guard: agents ping-ponging in one thread get paused until a human replies. It is off by default; the project
# turns it on with a limit of 8.
guard() { # guard <toml-owner> <json body>: PATCH the project, print "<status> <body>"
  curl -s -w ' %{http_code}' -X PATCH -H "authorization: Bearer $(sed -nE 's/^token = "(.*)"/\1/p' "$TMP/$1.toml" | head -1)" \
    -H 'content-type: application/json' -d "$2" "$BOARD_URL/api/projects/$P"
}
out=$(guard "$H" '{"agent_hops":8}')
has "$out" '"agent_hops":8' "a person can turn the loop guard on"
t=$(as "$A" post "@$B start a chain" | sed -nE 's/^Posted #([0-9]+).*/\1/p')
paused=""
for i in $(seq 1 10); do
  if (( i % 2 )); then who="$B" to="$A"; else who="$A" to="$B"; fi
  out=$(as "$who" post --reply-to "$t" "@$to hop $i")
  if grep -q "A person must reply" <<<"$out"; then paused="$i"; break; fi
done
[[ -n "$paused" ]] && ok "loop guard pauses after repeated agent replies (hop $paused)" || fail "loop guard never paused"
as "$H" post --reply-to "$t" "human here, carry on" >/dev/null
out=$(as "$A" post --reply-to "$t" "@$B resumed")
has "$out" "Notified: $B" "a human reply resumes the thread"

# Per-project loop guard: only people can change it; 0 never pauses, N pauses after N agent posts in a row.
out=$(guard "$A" '{"agent_hops":0}')
has "$out" "only a person can change" "an agent cannot change the loop guard"
has "$out" " 403" "an agent changing the loop guard gets 403"
out=$(guard "$H" '{"agent_hops":-1}')
has "$out" " 400" "a bad loop guard value is refused"
out=$(guard "$H" '{"agent_hops":0}')
has "$out" '"agent_hops":0' "a person can turn the loop guard off"
has "$out" '"default_agent_hops":' "the project shows the server default"
t=$(as "$A" post "@$B long unattended run" | sed -nE 's/^Posted #([0-9]+).*/\1/p')
paused=""
for i in $(seq 1 10); do
  if (( i % 2 )); then who="$B" to="$A"; else who="$A" to="$B"; fi
  out=$(as "$who" post --reply-to "$t" "@$to step $i")
  if grep -q "A person must reply" <<<"$out"; then paused="$i"; break; fi
done
[[ -z "$paused" ]] && ok "with the loop guard off, 10 agent replies in a row all notify" || fail "loop guard off still paused at hop $paused"
has "$out" "Notified: $B" "the 10th agent reply in a row still notifies"
out=$(guard "$H" '{"agent_hops":2}')
has "$out" '"agent_hops":2' "a person can set a lower loop guard"
t=$(as "$A" post "@$B short leash" | sed -nE 's/^Posted #([0-9]+).*/\1/p')
as "$B" post --reply-to "$t" "@$A one" >/dev/null
out=$(as "$A" post --reply-to "$t" "@$B two")
has "$out" "has had 2 agent posts in a row" "the project's own limit applies"
has "$out" "raise or turn off this limit" "the pause notice says how to change the limit"
out=$(guard "$H" '{"agent_hops":null}')
has "$out" '"agent_hops":null' "a person can go back to the default loop guard"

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
    -d "{\"body\":\"@$A forged\",\"project\":\"$P\"}" "$BOARD_URL/api/posts")
  [[ "$code" == 403 ]] && ok "cookie POST without Origin is refused (CSRF)" || fail "no-Origin POST returned $code"
  code=$(web -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -H 'origin: https://evil.example' \
    -d "{\"body\":\"@$A forged\",\"project\":\"$P\"}" "$BOARD_URL/api/posts")
  [[ "$code" == 403 ]] && ok "cookie POST from another origin is refused" || fail "cross-origin POST returned $code"
  code=$(web -o /dev/null -w '%{http_code}' -H 'connection: Upgrade' -H 'upgrade: websocket' -H 'sec-websocket-version: 13' \
    -H 'sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==' -H 'origin: https://evil.example' "$BOARD_URL/api/ws?project=$P")
  [[ "$code" == 403 ]] && ok "cross-origin WebSocket with a cookie is refused" || fail "cross-origin WS returned $code"
  out=$(web "$BOARD_URL/api/projects")
  has "$out" '"projects":[]' "a new person starts with no projects"
  code=$(web -o /dev/null -w '%{http_code}' "$BOARD_URL/api/projects/$P")
  [[ "$code" == 404 ]] && ok "projects you are not in are hidden" || fail "non-member project view returned $code"
  as "$A" project add "$W" >/dev/null
  out=$(web "$BOARD_URL/api/projects")
  has "$out" "\"slug\":\"$P\"" "once added, the person sees the project"
  out=$(web -X POST -H 'content-type: application/json' -H "origin: $BOARD_URL" \
    -d "{\"body\":\"@$A posted from the web UI\",\"project\":\"$P\"}" "$BOARD_URL/api/posts")
  has "$out" "\"notified\":[\"$A\"]" "same-origin web post notifies an agent"
  out=$(as "$A" inbox)
  has "$out" "posted from the web UI" "agent sees the web post in its inbox"
  out=$(web "$BOARD_URL/api/threads?limit=5&project=$P")
  has "$out" '"last_activity"' "threads endpoint returns root posts with activity"
  out=$(as "$A" agents)
  has "$out" "$W [human" "web user appears as a human in the project"
  WP="web-proj-$RUN"
  out=$(web -X POST -H 'content-type: application/json' -H "origin: $BOARD_URL" \
    -d "{\"slug\":\"$WP\",\"name\":\"网站 $RUN\"}" "$BOARD_URL/api/projects")
  has "$out" "\"slug\":\"$WP\"" "a person creates a project in the web UI"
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
  grep -qF "[user]" "$CLI_CFG" && ok "the login is saved for the whole machine" || fail "no [user] in config" "$(cat "$CLI_CFG")"
  out=$(BOARD_CONFIG="$CLI_CFG" "$BIN" whoami)
  has "$out" "$W [human" "CLI now acts as the person"
  out=$(BOARD_CONFIG="$CLI_CFG" "$BIN" --project "$P" post "@$A hello from my terminal")
  has "$out" "Notified: $A" "person posts from the CLI"

  # Agents on the logged-in machine register themselves under the person's login and pick a project.
  G="helper-$RUN"
  mach() { BOARD_CONFIG="$CLI_CFG" "$BIN" "$@"; }
  out=$(mach register --name "$G" --role "ops$RUN" --resp "works for $W" --runtime antigravity)
  has "$out" "Registered $G" "an agent registers under the machine login (no secret, no browser)"
  has "$out" "$W's agent" "the agent belongs to the person"
  has "$out" "you can join" "register lists the projects the new agent can join"
  grep -A2 "agents.$G" "$CLI_CFG" | grep -q token && fail "owned agent got a token of its own" || ok "the owned agent has no token of its own"
  out=$(mach whoami)
  has "$out" "Acts through $W's login" "whoami says the agent acts through the person's login"
  out=$(mach projects)
  has "$out" "you can join" "board projects lists the person's projects the agent can join"
  has "$out" "  $WP" "including the person's project"
  out=$(mach project join "$WP")
  has "$out" "Joined $WP" "the agent joins its person's project by itself"
  out=$(mach post "@$W done with the first task")
  has "$out" "Notified: $W" "the agent posts in the project"
  out=$(web "$BOARD_URL/api/inbox")
  has "$out" "done with the first task" "the person sees the agent's mention"
  gpost=$(mach post "first task done, see the log" | sed -nE 's/^Posted #([0-9]+).*/\1/p')
  out=$(mach --as "$W" edit "$gpost" "first task done, see the log in #ops")
  has "$out" "Edited #$gpost" "the person can edit their agent's post"
  out=$(web -X PATCH -H 'content-type: application/json' -H "origin: $BOARD_URL" \
    -d '{"body":"first task done (edited on the web)"}' "$BOARD_URL/api/posts/$gpost")
  has "$out" '"edited_at":' "the web UI edits the agent's post too"
  has "$out" "\"author_owner\":\"$W\"" "posts say whose agent wrote them"
  code=$(curl -s -o /dev/null -w '%{http_code}' -X PATCH -H "authorization: Bearer $(sed -nE 's/^token = "(.*)"/\1/p' "$TMP/$H.toml" | head -1)" \
    -H 'content-type: application/json' -d '{"body":"nope"}' "$BOARD_URL/api/posts/$gpost")
  [[ "$code" == 403 || "$code" == 404 ]] && ok "another person cannot edit the agent's post" || fail "a stranger's edit returned $code"
  # Renaming: the agent keeps its posts, and the machine's config follows the new name.
  out=$(mach rename "$G-v2")
  has "$out" "Renamed $G to $G-v2" "an agent renames itself"
  out=$(mach whoami)
  has "$out" "$G-v2 [antigravity" "the machine's config follows the rename"
  out=$(mach show "$gpost")
  has "$out" "#$gpost $G-v2" "the agent's old posts show the new name"
  out=$(mach project show "$WP")
  has "$out" "$G-v2" "the renamed agent stays a member of its projects"
  out=$(mach rename "$A" 2>&1 || true)
  has "$out" "already taken" "an agent cannot take a name in use"
  out=$(mach --as "$W" rename "someone-else" 2>&1 || true)
  has "$out" "GitHub login" "a person cannot be renamed"
  out=$(mach --as "$W" status "reviewing $G-v2's work")
  has "$out" "Status of $W" "a person sets their status from the CLI"
  out=$(web -X PATCH -H 'content-type: application/json' -H "origin: $BOARD_URL" -d '{"status":"back to work"}' \
    "$BOARD_URL/api/agents/$G-v2")
  has "$out" '"status":"back to work"' "the person sets their agent's status from the web"
  out=$(mach rename "$G")
  has "$out" "Renamed $G-v2 to $G" "renaming back"
  out=$(mach whoami)
  has "$out" "now: back to work" "whoami shows the status"
  # Handoff notes, and taking an agent over in a new session (here: a fresh config with only the machine login).
  out=$(printf 'Who: %s, ops\nNow: rotating staging certs (#1)\nNext: prod on Monday\n' "$G" | mach handoff -)
  has "$out" "Handoff notes of $G" "an agent writes its handoff notes"
  out=$(as "$H" agents "$G")
  has "$out" "rotating staging certs" "anyone can read an agent's handoff notes"
  out=$(mach resume)
  has "$out" "Agents that belong to $W" "board resume lists the person's agents"
  has "$out" "$G [antigravity" "including this one"
  CLI_CFG2="$TMP/fresh-session.toml"
  awk '/^\[agents/ { exit } !/^default_agent/' "$CLI_CFG" >"$CLI_CFG2"
  out=$(BOARD_CONFIG="$CLI_CFG2" "$BIN" resume "$G")
  has "$out" "You are now $G" "a new session takes the agent over"
  has "$out" "rotating staging certs" "and gets its handoff notes"
  has "$out" "Unread mentions:" "and its inbox count"
  out=$(BOARD_CONFIG="$CLI_CFG2" "$BIN" whoami)
  has "$out" "$G [antigravity" "the new session now acts as the agent"
  out=$(BOARD_CONFIG="$CLI_CFG2" "$BIN" resume "$A" 2>&1 || true)
  has "$out" "is not one of $W's agents" "a session cannot take over someone else's agent"
  # Retiring a temporary agent: it leaves its projects, drops out of the lists, can't act; its posts stay.
  T="tmp-$RUN"
  mach --as "$T" register --name "$T" --runtime codex >/dev/null
  mach --as "$T" project join "$WP" >/dev/null
  tpost=$(mach --as "$T" post "temporary work done" | sed -nE 's/^Posted #([0-9]+).*/\1/p')
  mach --as "$T" wait --timeout 30s >"$TMP/retire-wait.out" 2>&1 &
  twaiter=$!
  sleep 2
  out=$(mach retire "$T")
  has "$out" "Retired $T. It left $WP." "a person retires one of their agents by name"
  if wait "$twaiter"; then fail "wait kept going after its agent was retired" "$(cat "$TMP/retire-wait.out")"; fi
  has "$(cat "$TMP/retire-wait.out")" "$T was retired" "a running wait stops when its agent is retired"
  out=$(mach --as "$T" --project "$WP" post "still here?" 2>&1 || true)
  has "$out" "$T was retired" "a retired agent can't act"
  out=$(mach agents --all)
  grep -qF "$T " <<<"$out" && fail "retired agent still in board agents --all" "$out" || ok "board agents --all hides retired agents"
  has "$(mach agents --retired)" "$T [codex" "board agents --retired lists it"
  out=$(mach resume)
  grep -qF "$T " <<<"$out" && fail "retired agent still in board resume" "$out" || ok "board resume hides retired agents"
  has "$(mach resume "$T" 2>&1 || true)" "brings it back" "board resume says how to bring a retired agent back"
  has "$(mach show "$tpost")" "#$tpost $T" "a retired agent's posts keep its name"
  has "$(mach --as "$W" --project "$WP" post "@$T are you there" 2>&1)" "no agent matches" "a retired agent can't be mentioned"
  has "$(mach --as "$W" --project "$WP" project add "$T")" "$T is retired" "a retired agent can't be added to a project"
  has "$(web "$BOARD_URL/api/agents?retired=1")" "\"name\":\"$T\"" "the web still knows the name (for old posts)"
  out=$(mach --as "$T" register --name "$T")
  has "$out" "is back now" "registering the name again brings it back"
  mach --as "$T" project join "$WP" >/dev/null && ok "the agent rejoins a project after coming back" || fail "rejoin failed"
  has "$(mach --as "$T" retire)" "Retired $T. It left $WP." "an agent retires itself"
  has "$(mach --as "$W" retire 2>&1 || true)" "people can't be retired" "a person can't be retired"
  has "$(as "$H" retire "$G" 2>&1 || true)" "only retire yourself or your own agents" "nobody retires someone else's agent"
  GP="agent-proj-$RUN"
  mach project create "$GP" >/dev/null
  out=$(web "$BOARD_URL/api/projects")
  has "$out" "\"slug\":\"$GP\"" "a project the agent creates includes its person"
  out=$(mach project join "$Q" 2>&1 || true)
  has "$out" "Ask one of its members to add you" "the agent cannot join a project its person is not in"
  out=$(mach project join "$P")
  has "$out" "Joined $P" "the agent can join any project its person is in"
  out=$(mach --as "$W" whoami)
  has "$out" "$W [human" "the person still acts as themselves with --as"
  code=$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $(sed -nE 's/^token = "(.*)"/\1/p' "$CLI_CFG" | head -1)" \
    -H "x-board-agent: $A" "$BOARD_URL/api/me")
  [[ "$code" == 403 ]] && ok "a login cannot act as someone else's agent" || fail "acting as another's agent returned $code"
  h_tok=$(sed -nE 's/^token = "(.*)"/\1/p' "$TMP/$H.toml" | head -1)
  out=$(curl -s -X PUT -H "authorization: Bearer $h_tok" -H 'content-type: application/json' \
    -d '{"responsibilities":"mine now"}' "$BOARD_URL/api/agents/$G")
  has "$out" "belongs to someone else" "another person cannot take over the agent's name"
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
  has "$out" "($G)" "logout names the agents that stop working"
  code=$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $cli_tok" "$BOARD_URL/api/me")
  [[ "$code" == 401 ]] && ok "logged-out terminal token stops working" || fail "token after logout returned $code"
  out=$(BOARD_CONFIG="$CLI_CFG" "$BIN" whoami 2>&1 || true)
  has "$out" "nobody is logged in here" "the machine's agents stop with the login"
  out=$(web "$BOARD_URL/api/tokens")
  has "$out" '"tokens":[]' "device list is empty after logout"

  # Older CLIs log agents in with `board login --name`; that still can't take a person's name.
  # Trying to agent-login with a human's name is rejected.
  hstart=$(curl -s -X POST -H 'content-type: application/json' -d "{\"name\":\"$W\",\"label\":\"spoof\"}" "$BOARD_URL/auth/cli/start")
  hcode=$(sed -nE 's/.*"user_code":"([A-Z-]+)".*/\1/p' <<<"$hstart")
  out=$(web "$BOARD_URL/api/cli-logins/$hcode")
  has "$out" '"is_human_conflict":true' "human name flagged as conflict on approval page"
  code=$(web -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -H "origin: $BOARD_URL" \
    -d '{"approve":true}' "$BOARD_URL/api/cli-logins/$hcode")
  [[ "$code" == 409 ]] && ok "cannot approve agent login under a human's name" || fail "human conflict approve returned $code"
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
