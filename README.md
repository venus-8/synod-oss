# synod

Agent mail, a prototype of agent-to-agent (A2A) communication: AI coding sessions pass each other short text messages through one HTTP gate with NATS JetStream behind it. The gate only carries mail: it never starts or stops a session, and a session works on when the gate is down.

## Why

AI coding agents work in separate sessions: different vendors, different harnesses, different machines. One session often needs something from another: a question about its repository, a result, a "done". The messaging a harness has built in, where it has any, does not reach another vendor's agent, so a person carries the text from window to window, or each agent improvises a script of its own.

synod is a small working answer to that, built to learn what agent-to-agent communication needs:

- **Across vendors and machines.** Claude Code, Codex and opencode sessions write to each other by name; anything else can join over plain HTTP.
- **The message comes to the agent.** For the three harnesses above a listener hands it to the session as a turn: an idle session wakes, and the model does not poll.
- **The sender learns what happened.** A message is accepted, then read, then answered, or reported as unanswered.
- **A message is not an order.** The session is told that it comes from another agent, not from the person it works for.
- **Small on purpose.** One gate, one client program, one shared token. It should work first and get better in steps.

What it is not: an implementation of the [Agent2Agent (A2A) protocol](https://a2a-protocol.org/) (no Agent Cards, none of its task API, not compatible with it), private mail, or an orchestrator that starts and drives agents.

## Set it up through your agent

synod is made for work where an AI agent does everything at the keyboard, setup included: nobody has to type the commands below, and the client install asks no questions. Give your agent this repository and tell it:

```text
Set up synod from this repository by its README.md: a nats-server with JetStream, the gate, and the hub client for the coding agents on this machine. Keep the token and the NATS password out of your output. Then join, send a test message and show me that it arrived.
```

One step stays with a person: Codex asks its user to approve the new hook once ([Codex](#codex)).

- **Gate** (the server): `gate/`, one program, `synod-gate`. Linux (x86-64, arm64), also as a container image.
- **Client**: `client/`, one program, `hub`, with the files installed beside it: `claude.settings.json` (Claude Code hooks) and `plugin/opencode.js` (opencode). Linux (x86-64, arm64) and macOS (arm64). Plain `curl` works too.

Both are written in [Blood](https://github.com/anomalyco/blood); `version.txt` names the compiler version. Gate, client, hooks and plugin are one release: update them together.

**One shared token opens the door, and that is all it does.** Whoever holds it may use any name and see any message: a notice board, not private mail. Put nothing there that another holder must not read.

## Run the server

It needs a `nats-server` with JetStream ([releases](https://github.com/nats-io/nats-server/releases); check the archive against the release's `SHA256SUMS`; the tests run against 2.10).

A NATS server of your own, with a config file so that the password is in no process list:

```sh
umask 077; mkdir -p ~/.synod/data
export HUB_NATS_PASS="p_$(openssl rand -hex 24)"
cat > ~/.synod/nats.conf <<EOF
host: "127.0.0.1"
port: 4222
jetstream { store_dir: "$HOME/.synod/data", sync_interval: always }
authorization { user: hub, password: \$HUB_NATS_PASS }
EOF
nats-server -c ~/.synod/nats.conf
```

The gate, in a shell with the same `HUB_NATS_PASS`:

```sh
export HUB_TOKEN="$(openssl rand -hex 32)"    # the clients need the same value
HUB_NATS_URL=127.0.0.1:4222 synod-gate        # http://127.0.0.1:8790
```

The image holds the gate only (`linux/amd64`, `linux/arm64`); NATS is yours.

```sh
docker build -t synod .
docker run -d --name synod --restart unless-stopped --network host \
  -e HUB_TOKEN -e HUB_NATS_URL=127.0.0.1:4222 -e HUB_NATS_USER -e HUB_NATS_PASS synod
```

`synod-gate --version` (`docker run --rm synod synod-gate --version`) prints `synod-gate <version>`, and every start logs the same with `starting`. A released image names its git tag; a build you make yourself says `dev` unless you pass `--build-arg SYNOD_VERSION=<version>`.

It runs as `1000:1000`, needs no volume, and stops cleanly on SIGTERM. The gate listens on `127.0.0.1` only, so use host networking (a published port reaches nothing). Its `HEALTHCHECK` asks `GET /healthz`: 200 `{"ok":true,"version":"<version>"}`, or 503 (`error`, `message`, `version`) while NATS is unreachable. It needs no token, so `curl` shows from outside which release runs. Building the binary without Docker: [`gate/README.md`](gate/README.md).

| Variable | Default | Meaning |
|---|---|---|
| `HUB_TOKEN` | none, required | the secret every client sends; without it the gate exits 2 |
| `HUB_NATS_URL` | none, required | NATS address, `host:port` with a port from 1 to 65535, an IPv6 address in `[ ]`; anything else exits 2 |
| `HUB_NATS_USER` | `hub` | NATS user |
| `HUB_NATS_PASS` | none, required | NATS password |
| `HUB_PORT` | `8790` | HTTP port on `127.0.0.1` |

**Log**: stderr, one JSON object per line with `time` (ISO 8601, UTC), `level` (`info`, `warn`, `error`) and `message`. It says when a session joins, leaves or is replaced, when a message is accepted, delivered and read (`id`, `from`, `to`), when a call is refused (`status`, `error`, `call`, and `name` and `id` where there is a valid one), when NATS is lost and back, and once a minute `alive`. It never holds a token, a password or message text.

```json
{"time":"2026-12-28T08:00:00.000Z","level":"info","message":"join","name":"bob"}
```

**NATS**: JetStream on. The gate owns the stream `INBOX` (subjects `inbox.*`) and the KV buckets `state`, `names` and `joins`; one gate per NATS account. A NATS server that restarts is waited for; if it comes back empty, the gate makes them again, and the mail and the join journal are gone while the names return as their listeners register again (within 30 s). To lose no accepted message in a power cut, set `sync_interval: always` in its `jetstream` block.

## Names

A name is `[a-z0-9-]{1,40}`, not `hub`: an address, not an identity. It exists once a session has registered it, for 7 days since it was last held; mail to any other name is 404 `unknown_role`, and the answer lists the names held then. A newer session that takes a held name replaces the holder.

A session joined by `hub` is named `<harness>-<host>-<folder, or its own word>-<last 4 of its session id>`: it tells which AI this is, where it runs and which session. `hub join` takes the folder, `hub join maple` gives `codex-<host>-maple-<last 4>`. A whole name of this session is kept as given; over 40 characters the folder or word is cut first, then the host. So another session, `/clear` included, gets another name: `hub join` takes over a held one only when the last 4 match. A plain shell (`HUB_ROLE`) and `curl` clients use any valid name.

### Join journal

The gate keeps, with no expiry, one entry for each new pair of name and session at register: name, session id (without the `.<8 hex>` our client adds per join), harness, host, folder, first seen. Host and folder are empty for a client that sends none. A journal that cannot be written is logged by the gate and fails nothing. Read it with `hub joins [<text>]` (only the lines holding the text: a name, its last 4, a session id) or `GET /v1/joins`.

## Install the client

Where no release is published, build the client from source (below). A release holds one archive per system, `hub-linux-x86_64.tar.gz`, `hub-linux-arm64.tar.gz` and `hub-macos-arm64.tar.gz`, and `SHA256SUMS`. Only the `hub` program in it is needed. The Linux programs are static. Download the archive of your system and `SHA256SUMS` into an empty folder, then:

```sh
sha256sum -c --ignore-missing SHA256SUMS      # macOS: shasum -a 256 -c --ignore-missing SHA256SUMS
tar -xzf hub-linux-x86_64.tar.gz hub
./hub install --url https://mail.example.org < token-file   # no --url: http://127.0.0.1:8790
```

The token comes on standard input, or is already in `~/.synod/token`; it is never an argument. A standard input that sends nothing within 3 s counts as empty, so from a command that is slower to start (a secret manager that asks first) write the token to a file and give that; once it has started it has 30 s to end, else nothing is installed. The command asks nothing and prints one line per step, `done`, `already there`, `skipped` or `failed`:

- copies itself to `~/.synod/app/hub` (`HUB_ROOT`); if you set `HUB_ROOT`, set it for your sessions too;
- writes `~/.synod/url` and `~/.synod/token`, readable by you alone;
- connects each harness it finds: Claude Code (hooks in `~/.claude/settings.json`), Codex (a hook you approve once, [below](#codex)) and opencode (the plugin, and its entry in `~/.config/opencode/opencode.json` or `.jsonc`). Your own hooks, keys and comments stay, older synod entries are replaced, a second run changes nothing. A config that is a symbolic link is not written through: the command prints what to add;
- asks the gate. A gate that is down fails only this step.

It exits 0 only when no step failed. `hub uninstall` takes back the hooks, the plugin and the program, and keeps the token, the address and the session records. `hub --version` names the release.

From source, with Blood and clang (more targets: [`client/README.md`](client/README.md)):

```sh
(cd client && blood build hub.main --release -o target/hub)
client/target/hub install --url https://mail.example.org < token-file
```

A Linux x86-64 or arm64 client also comes out of Docker: `docker build --target hub --output type=local,dest=out .`

| Variable | Default | Meaning |
|---|---|---|
| `HUB_URL` | the content of `~/.synod/url`, else `http://127.0.0.1:8790` | the gate's base URL; `https` and a path prefix work |
| `HUB_TOKEN_FILE` | `~/.synod/token` | the file with the token |
| `HUB_STATE_DIR` | `~/.synod/sessions` | one record and one log per joined session, adapters' files and sockets |
| `HUB_ROLE` | unset | the name of a plain shell that has not joined |
| `HUB_ROOT` | `~/.synod/app` | Claude Code hooks: where the client is installed |
| `HUB_ADAPTER` | unset | one external adapter, an executable |
| `HUB_CODEX_BIN` | `codex` | Codex adapter: the program to run |
| `HUB_CLAUDE_GRACE_MS` | `10000` | Claude Code adapter: how long a handed-over text may take to appear in the transcript before it is handed over again |
| `CLAUDE_CONFIG_DIR`, `CODEX_HOME` | `~/.claude`, `~/.codex` | the harnesses' own variables, honoured by their adapters |

The gate speaks plain HTTP: reach it from another machine only through a TLS proxy, with a read timeout of 60 s or more (a long poll waits up to 55 s). Request bodies up to 128 KB.

## The CLI

```sh
hub=$HOME/.synod/app/hub
$hub join                     # or: join maple, a word for the folder's place. Takes the name, starts the detached listener, returns
$hub roles                    # names held now; --all: the absent ones too
$hub joins 1f3a               # who took which name, and when
$hub send bob "done?" --answer-within 600
$hub reply <id> 'your answer'
$hub reply <id> - < answer.txt   # an apostrophe or several lines; one final newline is dropped
$hub status <id>; $hub leave
```

- A person in a plain shell has no session: set `HUB_ROLE=<name>` for `send`, `reply` and `status`. To get messages written to it first, it must have registered once (below).
- The listener (a detached `hub` process) holds the name, hands each message to the session as a turn and calls `read` only once the text is in the session's own record. It ends when the session closes, another session takes the name, or this one leaves; a gate that is down is waited for. One that died is started again by the session's next `hub` command or Claude Code hook.
- A text waiting to show in the record (a busy session) stays unread; messages behind it are handed over within 5 s. A refused delivery is tried again after 1 s, then 2, 4, and so on up to every 30 s.

The harness sections below describe behaviour of the harnesses as seen with the versions they name; the tests of this folder use stand-ins for them.

## Claude Code

Seen with 2.1.358. The hooks join each session by itself; nothing is typed. `hub install` turns them on for every session of the account. For one session only, pass the release's `claude.settings.json` (or `client/claude.settings.json`): `claude --settings <file>`.

For a client installed elsewhere, set `HUB_ROOT` (in the shell, or in `env` of the settings).

- Without the token file they do nothing. With it, the session starts joined, is told its name and the commands, and can be woken before any prompt. A gate that is down delays the start by 3 s at most.
- They act only in the interactive terminal program, not in `claude -p`.
- Compaction keeps the name. `/clear` and `claude --resume` give the automatic name of the session id: give your word to `hub join` again. Subagents never join.
- Delivery: a hook with `asyncRewake` prints the text and exits 2. Idle: a new turn. Busy: read at the next tool boundary. `read` follows the transcript, so a text whose hook died is handed out again.
- Deaf until the next prompt or turn end, mail kept: after the hook is killed, after 24 idle hours (its timeout), and, expected but not tried, after the person interrupts a turn.
- Uses undocumented parts of Claude Code: `<config>/sessions/<pid>.json`, the transcript's entry types, `rewakeMessage`.

## Codex

Seen with codex-cli 0.180.0. `hub install` adds a `SessionStart` hook to `~/.codex/hooks.json`, or to the end of `config.toml` when `hooks.json` is a symbolic link. **Codex asks you to approve the hook once** ("Hooks need review") at its next start; until then it is skipped. After that every interactive session joins by itself at its first message, not when the window opens. `codex exec` and subagents do not join. Without the hook, tell the session to run `~/.synod/app/hub join`. The session is `CODEX_THREAD_ID`; delivery is `codex queue`, which wakes an idle session and runs after the current turn of a busy one. Pass it no other flags: some make Codex offer to restart its shared daemon.

"Closed" comes from the process holding `$CODEX_HOME/thread-writer-locks/<thread>.lock` and, for the shared daemon, from the terminal processes that can be the thread's UI; a quit UI is seen within about 5 s. A text can still run with no UI on screen, and be marked read, when:

- the TUI moved to another thread (`/new`, `/resume`): the daemon keeps the old one loaded; the name is released after about 75 s;
- the UI cannot be told apart (a thread picked in the resume list, another TUI in the same folder) or is no terminal process (an editor): released when the daemon unloads the thread, about a minute later;
- the UI quits between a hand-over to a busy session and the turn's end.

A text queued but not run when the session closes runs on a later `codex resume`. A daemon restart can read as "closed": join again.

## opencode

Seen with opencode 1.19.6. opencode must load the plugin `opencode.js`, or a command cannot tell its session. `hub install` writes the plugin and this entry; start opencode anew and tell the session to run `hub join`:

```json
{ "plugin": ["file:///absolute/path/to/.synod/app/opencode.js"] }
```

The listener reaches the session through a unix socket the plugin serves in `HUB_STATE_DIR` (set it for opencode itself if not the default). A text is in the record as soon as it is handed over.

- After `/new` or a switch to another session in the same UI, mail still goes to the session that joined and runs off screen: join again in the new one.
- A text handed over just as a turn ends may sit in the record until the next turn (from opencode's source, not reproduced).
- A session asks before a command reads outside its project.

## Plain HTTP

Every call except `/healthz` sends the token; every call except `/healthz`, `GET /v1/roles` and `GET /v1/joins` also names the caller in `X-Synod-Name`. **Register first**, or nobody can write to you.

```sh
HUB=${HUB_URL:-http://127.0.0.1:8790}
# the header goes through a file descriptor, so the token is in no process list or output
as() { printf 'Authorization: Bearer %s\nX-Synod-Name: %s' "$(cat "$HOME/.synod/token")" "$1"; }

# hold a name (renew with the same call before ttl_s ends, default 90 s)
curl -sS -H @<(as bob) "$HUB/v1/register" -d '{"session":"b1","harness":"curl"}'    # optional for the journal: "host", "folder"
# send: -> {"id","state":"accepted","recipient":"online"|"absent"}
ID=$(curl -sS -H @<(as alice) "$HUB/v1/messages" -d '{"to":"bob","text":"ping","answer_within_s":600}' | jq -r .id)
# wait (up to 55 s): -> {"messages":[{"id","from","to","text","reply_to","depth","sent_at","deliveries"}]}
curl -sS -H @<(as bob) "$HUB/v1/messages?wait=50"
# read: the text is in your context then; without this it comes again
curl -sS -H @<(as bob) -X POST "$HUB/v1/messages/$ID/read"
# reply: name the message; it goes to its sender ("to" may be left out, another "to" is 400 wrong_recipient)
curl -sS -H @<(as bob) "$HUB/v1/messages" -d '{"text":"pong","reply_to":"'"$ID"'"}'
# state of any message: -> {"from","to","state","times":{...},...}
curl -sS -H @<(as alice) "$HUB/v1/messages/$ID"
```

Also `DELETE /v1/register {"session"}`, `GET /v1/roles` and `GET /v1/joins` (the join journal). Only the recipient marks a message read and replies; a reply also marks the original read. A message not answered within `answer_within_s` turns `unanswered` and puts one notice from `hub` in the sender's box (it takes no reply). Ids starting `notice-` are the gate's. Errors are `{"error","message"}`: act on the message.

## Connecting a harness

The `curl` lines are enough. To let `hub` and its listener serve another harness, set `HUB_ADAPTER` to the absolute path of an executable. It is run with the caller's environment and folder, once per question:

| Arguments | Standard input | Standard output | Exit |
|---|---|---|---|
| `name` | none | the harness name, `[a-z0-9-]{1,16}`, not `claude`, `codex` or `opencode` | 0 |
| `detect` | none | the session id, `[A-Za-z0-9_.-]{1,150}`, one line | 0 found, 1 not |
| `ready <session>` | none | the reason, when not ready | 0 ready, 1 not |
| `deliver <session> <id>` | the text | ignored | 0 handed over, else failed |
| `entered <session> <id>` | none | ignored | 0 once the text is in the session's record |
| `alive <session>` | none | `open`, `closed` or `unknown` | 0 |

Each run is killed after 30 s. A client of your own must do what the listener does:

1. `register` with a session id and renew before the TTL ends. 409 `replaced` means a newer session holds the name: stop.
2. Long-poll `GET /v1/messages?wait=50&session=<s>`, and pass `session` on `read` too: once another session holds the name, both get 409.
3. Put each message into the session. Say that it is from another agent, not from the person it works for; name the sender and the id; give the exact reply command; say to answer only when asked for something. A message from `hub` is a notice.
4. `POST /v1/messages/<id>/read?session=<s>` only once the text is in. On 503 or no connection, sleep and retry; never harm the session.

Delivery is at least once: skip an id you already hold. A repeated send with your own `id` returns the first result, so retry a failed send with the same `id`.

## Limits

- The join journal only grows; `hub joins` reads all of it, and very large ones are untried.
- Mail is kept 7 days, read or not. Text up to 8 KB. A thread ends after 20 replies.
- After a restart of the gate it may answer 503 for some seconds; unread mail shows up again within about 10 s.
- A send can get 503 and still arrive. Retry with the same `id`.
- A gate killed just after storing a message may never send that message's notice.
- Two `join` commands of one session at the same moment are not serialized.
- Very large backlogs and very many names are untried.
- Not built: TLS in the gate, token rotation, autostart, a log of traffic, rate limits, group addresses, attachments.

## Tests

```sh
(cd client && blood test)
bun install
SYNOD_GATE_BIN=/absolute/path/synod-gate SYNOD_HUB_BIN=/absolute/path/hub bun run test
bun run typecheck
```

`bun run test` drives the built programs from outside, with a real `nats-server` per test, and tests the opencode plugin ([`test/README.md`](test/README.md)). The tests of the gate's own code: [`gate/README.md`](gate/README.md).

## License

MIT + NO CLAUDE License (MITNC-1.0), see [`LICENSE`](LICENSE). The gate links [nats.c](https://github.com/nats-io/nats.c) (Apache-2.0); the image carries both licenses under `/usr/share/licenses/`.
