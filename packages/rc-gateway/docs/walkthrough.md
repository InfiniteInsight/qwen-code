# Remote Control Walkthrough: From Zero to Multi-Device

This guide walks through setting up `rc-gateway` from a clean checkout and using
it to control a `qwen` session from a second device. It covers the golden
path - build, serve, pair, prompt - and the most common extensions: TLS,
browser CORS, chat bridges, policy, and notifications.

Commands below use `<port>` as a placeholder for whatever port the gateway
printed on startup, and `qwk_...` as a placeholder for a real token. Replace
both with the values you actually see.

## 1. Prerequisites

- Node.js 22 or later.
- A clone of the `qwen-code` monorepo.
- A project or workspace directory you want `qwen` to operate on (this is
  the directory the underlying `qwen serve` daemon will run against).

## 2. Build and Install

From the repository root:

```bash
npm install
npm run build --workspace @qwen-code/sdk
npm run build --workspace @qwen-code/rc-gateway
```

The SDK must be built first - `rc-gateway` depends on its compiled output.

## 3. Start the Gateway

From the repository root:

```bash
npx qwen-rc serve
```

Equivalently, once built:

```bash
node packages/rc-gateway/dist/cli.js serve
```

On startup, `qwen-rc serve`:

1. Spawns a `qwen serve` daemon bound to loopback only. This is the actual
   agent process; the gateway never exposes it directly.
2. Starts the gateway itself on a public-facing port, proxying and
   authenticating requests before they reach the daemon.
3. Generates a one-time pairing code and writes it to a file with `0600`
   permissions (owner read/write only). The file's path is printed to the
   console.
4. Prints its bind address (host and port) and current TLS status (on/off,
   and whether a certificate was found or issued).

Example startup output:

```
qwen-rc: daemon started on loopback (127.0.0.1:xxxxx)
qwen-rc: gateway listening on 0.0.0.0:<port> (tls: off)
qwen-rc: pairing code written to /home/you/.qwen/rc/owner-bootstrap.code (mode 0600)
```

Leave this process running for the rest of the walkthrough.

## 4. Pair Your First Client

Read the pairing code from the path printed above:

```bash
cat /home/you/.qwen/rc/owner-bootstrap.code
```

Redeem it against the gateway:

```bash
curl -X POST http://localhost:<port>/rc/pair/redeem \
  -H 'Content-Type: application/json' \
  -d '{"code": "<pairing-code>", "label": "my-laptop"}'
```

The response looks like:

```json
{
  "id": "tok_01h...",
  "token": "qwk_ab12cd34...",
  "scopes": ["owner"]
}
```

The `qwk_`-prefixed token carries owner scope - full control of the
gateway. **It is shown only once.** Save it somewhere safe (a password
manager or local secrets file); the gateway does not store it in retrievable
form and cannot show it to you again. If you lose it, pair again with a new
code or mint a new one from an already-authenticated client.

## 5. Use the Token

With `qwk_...` as your saved owner token:

List active sessions:

```bash
curl http://localhost:<port>/workspace/sessions \
  -H 'Authorization: Bearer qwk_...'
```

Get gateway capabilities (feature flags, supported bridges, limits):

```bash
curl http://localhost:<port>/capabilities \
  -H 'Authorization: Bearer qwk_...'
```

Attach to a session's live event stream (Server-Sent Events):

```bash
curl -N http://localhost:<port>/session/<id>/events \
  -H 'Authorization: Bearer qwk_...'
```

Send a prompt into that session:

```bash
curl -X POST http://localhost:<port>/session/<id>/prompt \
  -H 'Authorization: Bearer qwk_...' \
  -H 'Content-Type: application/json' \
  -d '{"content": "Hello from remote!"}'
```

Keep the `events` stream open in one terminal while sending prompts from
another to watch responses arrive in real time.

## 6. Enable TLS (Production)

Running with TLS is required before exposing the gateway beyond your own
loopback or a trusted LAN.

**Option A: ACME / Let's Encrypt (automatic).** Requires a real domain
name pointing at this host and port 443 reachable from the internet for the
HTTP-01 challenge. Point the gateway at your domain and it will provision
and renew the certificate automatically - no manual certificate handling.

**Option B: Manual certificate.** Supply your own certificate and key
files (for example, ones issued by an internal CA or a wildcard cert you
already manage) and point the gateway's TLS configuration at their paths.

Once TLS is active, the pairing output additionally includes the
certificate's TLS fingerprint, so a client operator can manually verify
they're connecting to the right host out of band (e.g. by comparing the
fingerprint over a phone call or a separate secure channel) before trusting
the connection.

## 7. Browser Access (CORS)

By default the gateway only admits requests from the daemon's own UI
origin, which is auto-admitted with no extra configuration - useful for a
local web UI served alongside the daemon.

For any other browser-based client (a separate web app on a different
origin), you have two options:

**Mint a pairing code that pre-admits the origin:**

Set `allowOrigin: true` (or supply the origin explicitly, depending on your
mint request) when generating the pairing code, and redemption from that
origin will register it automatically.

**Or admit an origin manually**, once you already hold a token:

```bash
curl -X POST http://localhost:<port>/rc/cors \
  -H 'Authorization: Bearer qwk_...' \
  -H 'Content-Type: application/json' \
  -d '{"origin": "https://your-app.example"}'
```

List currently admitted origins:

```bash
curl http://localhost:<port>/rc/cors \
  -H 'Authorization: Bearer qwk_...'
```

## 8. Set Up a Telegram Bridge

1. Create a bot via [@BotFather](https://t.me/BotFather) in Telegram and
   copy the bot token it gives you.
2. Mint a bridge-scoped pairing code from the gateway (narrower than owner
   scope - the bridge only needs to relay prompts and receive events) and
   redeem it to get a `qwk_...` token for the bridge.
3. Start the bridge sidecar:

```bash
npx qwen-rc-bridge telegram \
  --bot-token <telegram-bot-token> \
  --gateway http://localhost:<port> \
  --rc-token qwk_...
```

Once running, users who message the bot in Telegram can send prompts and
receive the agent's responses directly in the chat. The bridge identifies
each Telegram user to the gateway as a distinct sub-actor (for example,
`telegram:alice`), so audit logs and policy decisions can distinguish
between different people using the same bridge token.

## 9. Set Up a Discord Bridge

The flow mirrors Telegram:

1. Create a Discord application and bot in the
   [Discord Developer Portal](https://discord.com/developers/applications)
   and copy its bot token.
2. Mint a bridge-scoped pairing code and redeem it for a `qwk_...` token.
3. Start the bridge sidecar:

```bash
npx qwen-rc-bridge discord \
  --bot-token <discord-bot-token> \
  --gateway http://localhost:<port> \
  --rc-token qwk_...
```

As with Telegram, each Discord user is tracked as a sub-actor of the bridge
token.

## 10. Policy Engine

Policy rules let you auto-approve safe actions, require confirmation for
risky ones, and outright deny dangerous ones - without manually approving
every tool call from a remote client.

**Upgrading from an earlier version? Read this before you rely on an
existing policy file.** Rule matching was previously broken against real
permission frames, so `tool:` and `pathGlob:` rules never matched a real
call - they sat inert no matter what action they specified. This release
fixes matching, which means **`deny` rules begin blocking and `allow` rules
begin auto-approving for the first time** the moment you upgrade. Before you
trust an existing file, run
`qwen-rc policy lint <file>` - it reports how many `allow` rules are newly
effective and warns on any that were written against a tool name (e.g.
`write_file`) whose ACP kind also covers other tools (e.g. `edit`) it wasn't
written to cover. The gateway only ever sees a call's ACP kind, never its
tool name, so a rule naming one of those shared-kind tools cannot
distinguish it from the others remotely - `allow` on `write_file` also
allows `edit`.

Create `~/.qwen/rc/policy.yaml` (per-user; applies across every workspace
unless overridden below):

```yaml
defaults:
  action: prompt
rules:
  # `tool` is the ACP kind: read | search | edit | execute | fetch | other.
  # A known tool name (e.g. run_shell_command) is accepted and mapped to its
  # kind - note that mapping is lossy: write_file and edit share `edit`.
  - id: allow-reads
    match: { tool: read }
    action: allow

  # pathGlob matches every path the call touches, INCLUDING paths a shell
  # command reads or writes, so this also blocks `cat .env`. `priority: 10`
  # is REQUIRED here: `tool` alone scores 100 in the specificity ordering,
  # higher than pathGlob's 30, so without an explicit priority this rule
  # would lose to allow-reads above and a `read_file` on `.env` would be
  # auto-approved instead of denied (see "Rule ordering and the precedence
  # trap" below).
  - id: deny-dotenv
    match: { pathGlob: ['**/.env*'] }
    action: deny
    reason: secrets
    priority: 10

  # operation narrows to read | write | execute. Given the same priority,
  # for the same reason as deny-dotenv above.
  - id: deny-writes-to-config
    match: { pathGlob: ['**/config/**'], operation: write }
    action: deny
    priority: 10
```

This example auto-approves calls of kind `read` (e.g. `read_file`) -
except where a higher-priority deny also matches: `read_file` on `.env`
is denied by `deny-dotenv`, not auto-approved by `allow-reads`, because of
the explicit `priority: 10` above. (`grep_search` is kind `search`, a
different ACP kind from `read`, so `allow-reads` never applies to it
regardless of priority.) The two deny rules block any call that touches a
`.env*` file anywhere under the project root - including one reached
through a shell command such as `cat .env` - and any write anywhere under
`config/`. Anything no rule matches falls through to `defaults.action`,
`prompt` here, so the operator is asked.

`pathGlob` patterns are always anchored to the project root, regardless of
the tool call's own working directory, and an unrecognized `tool` value (not
a known kind or tool name) is a load error rather than a silent no-op. A
leading single `/` in a pattern (e.g. `/etc/**`) is still relative to the
project root (`<projectRoot>/etc/**`), NOT the filesystem root; a
filesystem-absolute pattern needs a doubled leading slash (`//etc/**`). A
deny written for a real absolute path using a single `/` silently never
fires - it matches a path under the project root that doesn't exist.

**Rule ordering and the precedence trap.** Rules are evaluated in
`(priority desc, specificity desc, index asc)` order, and the first
matching rule wins. Specificity is a fixed score per match field present on
a rule: `tool` scores 100 (or 90 for a tool glob like `read*`), while
`pathGlob` and `operation` each score only 30. That means a broad `tool:`
allow OUTRANKS a narrower `pathGlob`/`operation` deny by default, even
though the deny reads as more specific - exactly the trap `deny-dotenv` and
`deny-writes-to-config` above avoid by setting an explicit `priority`.
Whenever a `deny` must beat a broader `allow`, give the `deny` a higher
`priority` than the `allow`; do not rely on `pathGlob`/`operation` alone to
out-rank a `tool:` rule.

For a per-project override, create `<workspaceCwd>/.qwen/policy.yaml` in the
directory the `qwen serve` daemon is running against. A workspace file can
only make the policy stricter, because it can arrive with a cloned repository
or be written by the model itself. It may add `deny` and `prompt` rules. Its
`allow` rules and its `defaults` block are ignored, and the gateway logs
each one it ignores. The two files are decided separately, and the workspace
decision applies only when it is stricter than the user one (`deny` beats
`prompt`, which beats `allow`). So a workspace `deny` or `prompt` tightens a
user `allow` or the user default, whatever the priorities. A workspace
`prompt` never softens a user `deny`, and no workspace `priority` outranks a
user rule. `priority` only orders rules within the same file.

`originScope` and `sessionTag` are accepted by the schema but are never
populated by the running gateway, so a rule that matches on either of them
can never match.

Lint the file for syntax and rule-shape errors, and see the
newly-effective-rule advisories described above:

```bash
npx qwen-rc policy lint ~/.qwen/rc/policy.yaml
```

Linting a workspace file (`<dir>/.qwen/policy.yaml`) also fails, with exit
code 1, when the file contains an `allow` rule or a `defaults` block. Each
part the gateway would ignore is listed, so check a cloned repository's file
this way before you run the gateway on it.

Dry-run the effective, layered policy against a single simulated call,
without a running gateway:

```bash
npx qwen-rc policy explain read --path=src/index.ts
```

Pass the ACP kind (e.g. `read`, `execute`) as the argument, plus any of
`--args=`, `--path=`, `--operation=read|write|execute` (repeatable or
comma-separated, e.g. `--operation=read,write`), `--scope=`, `--tag=`, or
`--project-root=` to shape the simulated call. `--project-root` overrides
the default `process.cwd()` anchor for both the simulated `pathGlob`
matching and the workspace policy-file layer - pass it when running
`explain` from somewhere other than the daemon's actual workspace, or the
reported verdict can diverge from real enforcement. The output lists each
rule in evaluation order as matched, skipped, or not-reached, followed by
the resulting decision.

The policy engine watches the file and hot-reloads it on change - no
gateway restart needed after editing rules.

## 11. Notification Routing

To receive push notifications about session activity (for example, when a
long-running task finishes while you're away), subscribe a browser push
endpoint:

```bash
curl -X POST http://localhost:<port>/rc/push/subscribe \
  -H 'Authorization: Bearer qwk_...' \
  -H 'Content-Type: application/json' \
  -d '{
    "endpoint": "https://push-service.example/abcd",
    "keys": { "p256dh": "<key>", "auth": "<key>" }
  }'
```

(The object above is a standard browser `PushSubscription`, typically
obtained from `pushManager.subscribe()` in your client code.)

Configure which events route to which channels in `routing.yaml`, for
example directing critical failures to push notifications and routine
completions to a bridge chat.

Quiet hours suppress non-critical notifications during a configured
window (e.g. overnight) so you aren't woken up by routine activity;
critical-kind notifications bypass quiet hours and are delivered
regardless.

## 12. Cross-Session Search

Search full text across every session's history:

```bash
npx qwen-rc search "error handling"
```

To restrict the search to a single fork tree (a session and everything
forked from it), use lineage filtering:

```bash
npx qwen-rc search "error handling" --lineage <sessionId>
```

## 13. Useful Commands

```bash
# Verify the audit log's integrity (detects tampering or gaps)
npx qwen-rc audit verify

# Discover other qwen-code daemons on the local network via mDNS
npx qwen-rc daemons discover

# Show currently active notification routing rules
npx qwen-rc routing rules

# Dry-run a routing rule against a sample event
npx qwen-rc routing test
```

## 14. Token Management

Additional clients don't need owner scope. Mint pairing codes with
reduced scopes (for example, read-only or session-specific access) for
each new device or bridge, so a compromised client token can only do what
it actually needs to.

To immediately invalidate every issued token (for example, after a
suspected leak), revoke everything at once:

```bash
curl -X POST http://localhost:<port>/rc/tokens/revoke-all \
  -H 'Authorization: Bearer qwk_...'
```

Every client will need to re-pair after a revoke-all.

Tokens have a 180-day maximum age, with sliding renewal on active use -
a token that's regularly used stays valid, while one that's dormant will
eventually expire and require re-pairing.

## 15. Mid-Turn Recovery

When a workspace daemon dies (crash, OOM kill, `SIGKILL`), the gateway
detects the exit, frees the pool slot, and automatically respawns the
daemon and resumes every affected session in place - same session ids,
gapless event stream. No manual intervention required.

### What happens on a daemon crash

1. **Death detection.** The pool marks the entry dead, frees the
   `maxDaemons` cap slot, and writes a `daemon_died` audit row
   (exit code, signal, affected session count - no workspace path).
2. **Recovery saga.** The orchestrator respawns the workspace daemon
   via `getOrSpawn`, then resumes each affected session sequentially
   via `resumeSession`. If the respawn fails, all sessions are marked
   unrecoverable.
3. **Marker frames.** Per session, the gateway appends a
   `session_interrupted` frame to the WAL (carrying `recovered`,
   `hadInFlightTurn`, `exitCode`). On success it also appends
   `session_recovered` (`tookMs`). Both frames are durable - a
   reconnecting client replays them via the existing Last-Event-ID
   mechanism.
4. **Event-id continuity.** The respawned daemon's bus epoch starts
   its ids low again. The relay renumbers them so downstream ids never
   go backwards or collide with pre-crash WAL ids: a gapless sequence
   for every watcher, old or new.
5. **Recovery-pending attach.** A client that connects (or reconnects)
   while recovery is in progress is held (no headers sent) for up to
   60 seconds. Once the session is recovered, the WAL replays and the
   live stream continues. If recovery fails, the WAL replays including
   the terminal `session_interrupted { recovered: false }` marker,
   then the stream closes.

### What is NOT recovered

The interrupted turn is never re-sent. The agent's in-memory context
for that turn is lost. The user decides whether to resend the prompt -
the web banner makes the state visible.

A session ended on purpose (End session in the phone UI, or any
`POST /session/:id/end`) is not a crash either, and nothing brings it
back on its own. The gateway records the end in
`~/.qwen/rc/ended-sessions.json`, which outlasts a restart. It then
refuses every automatic revival of that session: a host tab's re-attach
gets `410 session_ended` and the tab closes, and an automatic resume
gets `409 session_ended`. Automatic resumes include the page's
self-heal, background resyncs, and the Android shell's background
stream. A crashed tab of an ended session is not reopened either, and
an ended Antigravity session is not loaded again by a read. Only
a person brings it back. That means a tap on the conversation, which
sends `explicit: true` on `POST /session/:id/resume`, or a first
`qwen-rc attach --session <id>`, which Open in WSL tab and Reopen also
run. The record is cleared when one of those succeeds.

### Web banner

The phone UI shows a non-blocking banner above the transcript:

- **`session_interrupted`** - "Daemon crashed - this turn was
  interrupted" (plus "and not recovered" when `recovered: false`).
  The unrecovered variant persists until the user's next prompt is
  accepted.
- **`session_recovered`** - clears the crash banner and briefly shows
  "session recovered" (auto-fades).

### The session WAL

The durable replay and id renumbering above live in the gateway's
session write-ahead log (WAL), which is on by default:

| Flag                       | Environment                  | Default      | Effect                                                                                                                             |
| -------------------------- | ---------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `--wal-dir <dir>`          | `QWEN_RC_WAL_DIR`            | `~/.qwen/rc` | The WAL is written to `<dir>/wal/`, so `~/.qwen/rc/wal/` by default. That directory is created owner-only (0700).                  |
| `--no-wal`                 | `QWEN_RC_NO_WAL=1`           | off          | Run without a WAL: one daemon subscription per watcher, raw event ids, no durable replay, no marker frames. Wins over `--wal-dir`. |
| `--wal-retention-days <n>` | `QWEN_RC_WAL_RETENTION_DAYS` | `7`          | A session whose WAL has not been written for this many days is removed.                                                            |
| `--wal-max-mb <n>`         | `QWEN_RC_WAL_MAX_MB`         | `512`        | Past this size, the least recently written sessions are removed until the WAL fits.                                                |

The boot log names the directory in use (`session WAL: /home/you/.qwen/rc/wal ...`)
or says the WAL is off. With the WAL on, every watcher of a session
shares one daemon subscription: each event is written to the WAL once
and handed to every watcher, and a client that reconnects with
`Last-Event-ID` replays what it missed from the WAL. A client whose
`Last-Event-ID` is older than anything the WAL still holds gets
`412 replay_truncated` with `recovery: "reload"`: reload the
conversation in full (`POST /session/:id/resume`) and watch from that
response's `lastEventId`.

Each session's log is capped as it is written (10,000 events, 24
hours). On top of that the WAL directory is swept at boot and every
hour: a session's files are removed as a unit, a session that is being
watched is never removed, and a sweep that removed anything writes one
`wal_pruned` audit row with counts and the bounds (no session ids or
paths).

### Audit and notifications

| Audit action          | When                             | Detail                               |
| --------------------- | -------------------------------- | ------------------------------------ |
| `daemon_died`         | Child process exits              | `exitCode`, `signal`, `sessionCount` |
| `session_interrupted` | Per session, after outcome known | `outcome` (ok / failed)              |
| `session_recovered`   | Per session, on success only     | -                                    |

Push notification kinds: `session.interrupted` (bypasses quiet hours;
owner + write scope) and `session.recovered` (owner + write + read
scope; respects quiet hours).

### Operator verification

Kill a running daemon to verify recovery works end to end:

```bash
# Find the workspace daemon's PID (from the gateway's process tree)
pgrep -P $(systemctl --user show qwen-rc-gateway -p MainPID --value) -a | grep 'qwen serve'

# Kill it (SIGKILL simulates an OOM kill)
kill -9 <pid>
```

Within a few seconds: the gateway respawns the daemon, resumes all
sessions, and any connected SSE client sees `session_interrupted`
followed by `session_recovered` in the stream. The audit log records
`daemon_died`, `session_interrupted`, and `session_recovered`.
