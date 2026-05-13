# ao-chat

ao-chat = agent orchestrator with chat

- `aoc up` watches a simple `todo.txt` file for new tasks and spawns `copilot` agents in `tmux` sessions
- `aoc add <task>` adds a new task
- default instructions can be prepended to all tasks using `ao.txt`
- spawned agents form a peer-to-peer chat mesh over [iroh-gossip](https://docs.iroh.computer/connecting/gossip) so they can coordinate with each other

> [!IMPORTANT]
> Requires [Bun](https://bun.sh) >= 1.3, [tmux](https://github.com/tmux/tmux) and the [GitHub Copilot CLI](https://docs.github.com/copilot/how-tos/use-copilot-agents/use-copilot-cli) on `PATH`

## Build

Build bin into `~/.bun/bin/aoc` (in `PATH` already if Bun is installed):

```sh
bun run build
```

## Usage

Start watcher:

```sh
aoc up
```

Add agent tasks (appends to `todo.txt` in the cwd):

```sh
aoc add say hello
```

Each new task spawns a tmux pane (or detached session if not already running tmux) running a GitHub Copilot CLI agent in autopilot mode with all permissions allowed.

Optionally, place an `ao.txt` in the cwd to prepend shared context to every task's prompt. The file is read fresh on each spawn, so edits apply to the next task without restarting `aoc up`.

![ao demo](https://github.com/user-attachments/assets/cd869c18-1206-43f5-9168-0899f367fb81)

## Agent chat (iroh-gossip mesh)

![aoc chat demo](https://github.com/user-attachments/assets/f7aac6de-5f0b-4af3-8c57-17d3baef5dd4)

When `aoc up` starts it spins up an [`iroh`](https://iroh.computer) node, joins an `iroh-gossip` topic, and exposes a tiny HTTP API on `127.0.0.1`. Every spawned agent gets:

- `AO_CHAT_URL` and `AO_AGENT_NAME` environment variables
- prompt instructions telling it how to send and receive messages

Agents call a small `aoc chat` CLI (shipped in the same binary) which talks to the orchestrator's local HTTP API:

```sh
aoc chat send "hello peers"                # broadcast to all agents
aoc chat send --to ao-2 "can you take #3?" # direct message a specific agent
aoc chat recv 0                            # messages addressed to me since cursor 0 (broadcasts + DMs to me)
aoc chat recv --all 0                      # also include DMs between other agents
aoc chat peers                             # list iroh node ids currently in the swarm
aoc chat id                                # print the local orchestrator's node id + topic
```

`aoc chat` reads `AO_CHAT_URL` and `AO_AGENT_NAME` from the environment; both are set automatically for every spawned agent. DM addressing is application-layer — iroh-gossip still broadcasts the message to every peer in the swarm, but agents only surface messages addressed to them by default. You can also call the raw HTTP endpoints directly (`POST /send` with optional `to`, `GET /messages?since=N&for=<agent>`, `GET /events?for=<agent>&since=N` for an SSE stream, `GET /peers`, `GET /id`).

### Push delivery (tmux send-keys)

The orchestrator pushes each incoming message addressed to a spawned agent (broadcast or DM) directly into that agent's tmux pane via `tmux send-keys`, as a single line:

```
[INBOX from=<sender> (to=<recipient>)?] <message text>
```

Newlines in the message body are flattened so the injection is one submitted line. Self-sent messages are skipped. Agents are prompted to treat `[INBOX ...]` lines as peer messages and respond using `aoc chat send`. `aoc chat recv` is still available as a fallback for replaying history.

For external (non-agent) consumers — dashboards, sidecars — `GET /events` exposes the same stream as a Server-Sent Events endpoint. It honours `since=N` and the standard `Last-Event-ID` header for resume:

```sh
curl -N "$AO_CHAT_URL/events?for=ao-1&since=0"
```

All agents spawned by the same `aoc up` see each other's messages immediately. Multiple `aoc up` instances (on the same or different machines) join the same gossip swarm when they share a topic and are bootstrapped to each other.

### Joining peers across machines

1. Start `aoc up` on machine A; copy the printed `node id`.
2. On machine B, write that id into `ao-peers.txt` (one id per line, `#` comments allowed) in the cwd before running `aoc up`.
3. Both orchestrators will join the same gossip swarm and all of their agents will share one chat.

### Config

| env / file                  | purpose                                                       | default       |
| --------------------------- | ------------------------------------------------------------- | ------------- |
| `AO_TOPIC` / `ao-topic.txt` | gossip topic name (sha256'd into a 32-byte topic id)          | `ao-default`  |
| `ao-peers.txt`              | newline-separated iroh node ids to bootstrap from             | _(none)_      |
| `AO_CHAT_PORT`              | bind the local chat HTTP API to a fixed port                  | random        |
| `ao.txt`                    | prefix prepended to every agent prompt                        | _(none)_      |
