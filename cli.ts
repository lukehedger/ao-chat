#!/usr/bin/env bun
import { watch } from "node:fs";
import { appendFile } from "node:fs/promises";
import { startChat } from "./chat.ts";

const [, , cmd, ...args] = Bun.argv;

switch (cmd) {
	case "up":
		await up();
		break;
	case "add":
		await add(args);
		break;
	case "chat":
		await chat(args);
		break;
	default:
		usage();
		process.exit(cmd ? 1 : 0);
}

async function readOptional(path: string): Promise<string> {
	const f = Bun.file(path);
	return (await f.exists()) ? (await f.text()).trim() : "";
}

async function readLines(path: string): Promise<string[]> {
	const txt = await readOptional(path);
	if (!txt) return [];
	return txt
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l && !l.startsWith("#"));
}

function chatInstructions(name: string, url: string): string {
	return [
		`# agent identity`,
		`You are agent "${name}" in a peer-to-peer agent mesh. Other agents are working alongside you and you can chat with them.`,
		``,
		`# inbox (push)`,
		`Incoming chat messages addressed to you (broadcasts + DMs to "${name}") are pushed directly into your prompt as a single line:`,
		`    [INBOX from=<sender>${" "}(to=<recipient>)?] <message text>`,
		`Treat each such line as a peer message you should consider responding to. The orchestrator submits it on your behalf, so it will arrive between your normal turns.`,
		``,
		`# chat send`,
		`Use the \`aoc chat\` subcommands (via the Bash tool) to talk back to peers:`,
		``,
		`- Broadcast a message to all agents:`,
		`    aoc chat send <your message>`,
		``,
		`- Direct message a specific agent (e.g. "ao-2"):`,
		`    aoc chat send --to <agent-name> <your message>`,
		``,
		`- List current peers:`,
		`    aoc chat peers`,
		``,
		`Fallback (if a pushed [INBOX ...] line was garbled or you want to scan history) you can pull on demand:`,
		`    aoc chat recv <N>            # broadcasts + DMs to "${name}" since cursor N (start N=0; advance to returned "next")`,
		`    aoc chat recv --all <N>      # also include DMs between other agents`,
		`Output: JSON {"messages":[{"id","ts","from","to?","text"}, ...], "next": <new N>}.`,
		``,
		`Environment already set for you: AO_AGENT_NAME=${name}, AO_CHAT_URL=${url}.`,
		`Messages you send are automatically tagged with from="${name}".`,
		``,
		`Guidelines:`,
		`- Prefer DMs (--to) when addressing one specific agent; broadcast when sharing info useful to everyone.`,
		`- Use chat to share findings, ask peers for help, avoid duplicate work, or hand off subtasks. Ignore [INBOX ...] lines that aren't relevant to you.`,
		`- Keep messages short and actionable.`,
	].join("\n");
}

async function up(): Promise<void> {
	const path = `${process.cwd()}/todo.txt`;

	if (!(await Bun.file(path).exists())) {
		await Bun.write(path, "");

		console.log(`created ${path}`);
	}

	let offset = Bun.file(path).size;

	let counter = 0;

	const inTmux = !!process.env.TMUX;

	const spawned = new Set<string>();

	const topic =
		process.env.AO_TOPIC ||
		(await readOptional(`${process.cwd()}/ao-topic.txt`)) ||
		"ao-default";
	const bootstrap = await readLines(`${process.cwd()}/ao-peers.txt`);
	const chatPort = process.env.AO_CHAT_PORT
		? Number(process.env.AO_CHAT_PORT)
		: 0;

	console.log("starting iroh-gossip mesh…");
	const chat = await startChat({
		topic,
		bootstrap,
		port: chatPort,
		onLog: (line) => console.log(`[chat] ${line}`),
	});

	console.log(`chat api:  ${chat.url}`);
	console.log(`topic:     ${chat.topic}`);
	console.log(`node id:   ${chat.nodeId}`);
	if (bootstrap.length) {
		console.log(`bootstrap: ${bootstrap.length} peer(s)`);
	}

	console.log(`watching ${path}`);

	if (!inTmux) {
		console.log("(not inside tmux - agents will run in detached sessions)");
	}

	let shuttingDown = false;
	async function cleanup(): Promise<void> {
		if (shuttingDown) return;
		shuttingDown = true;
		const tmuxCmd = inTmux ? "kill-window" : "kill-session";

		for (const name of spawned) {
			Bun.spawnSync(["tmux", tmuxCmd, "-t", name], {
				stdout: "ignore",
				stderr: "ignore",
			});
		}

		spawned.clear();

		try {
			await chat.shutdown();
		} catch {}
	}

	for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
		process.on(sig, () => {
			cleanup().finally(() => process.exit(0));
		});
	}

	process.on("exit", () => {
		// best-effort sync cleanup of tmux only; chat shutdown is async
		const tmuxCmd = inTmux ? "kill-window" : "kill-session";
		for (const name of spawned) {
			Bun.spawnSync(["tmux", tmuxCmd, "-t", name], {
				stdout: "ignore",
				stderr: "ignore",
			});
		}
	});

	watch(path, () => {
		tail().catch((err) => console.error("tail failed:", err));
	});

	async function tail(): Promise<void> {
		const file = Bun.file(path);
		const size = file.size;

		if (size < offset) offset = 0;

		if (size <= offset) return;

		const start = offset;

		offset = size;

		const text = await file.slice(start, size).text();

		const prefix = await readOptional(`${process.cwd()}/ao.txt`);

		for (const line of text.split("\n")) {
			if (!line.trim()) continue;

			const name = `ao-${++counter}`;

			const chatPrompt = chatInstructions(name, chat.url);
			const parts = [chatPrompt, prefix, line].filter((p) => p && p.length);
			const prompt = parts.join("\n\n");
			const envExports = [
				`AO_CHAT_URL=${chat.url}`,
				`AO_AGENT_NAME=${name}`,
				`AO_TOPIC=${chat.topic}`,
			]
				.map((kv) => `export ${kv}`)
				.join("; ");
			const shellCmd = `${envExports}; copilot --autopilot --allow-all -i '${prompt.replace(/'/g, "'\\''")}'`;

			const args = inTmux
				? ["tmux", "new-window", "-d", "-n", name, shellCmd]
				: ["tmux", "new-session", "-d", "-s", name, "-n", name, shellCmd];

			Bun.spawn(args, { stdout: "inherit", stderr: "inherit" });

			spawned.add(name);

			// Push delivery: when a chat message addressed to this agent (broadcast
			// or DM to it) arrives, inject it as a single line into the agent's
			// tmux pane via `tmux send-keys`. Skip self-sent messages to avoid
			// loops. Newlines in the message body are flattened so the injection
			// remains a single submitted line.
			chat.subscribe((m) => {
				if (m.from === name) return;
				if (m.to && m.to !== name) return;
				const oneLine = m.text.replace(/[\r\n]+/g, " ");
				const payload = `[INBOX from=${m.from}${m.to ? ` to=${m.to}` : ""}] ${oneLine}`;
				Bun.spawn(["tmux", "send-keys", "-t", name, payload, "Enter"], {
					stdout: "ignore",
					stderr: "ignore",
				});
			});

			console.log(
				inTmux
					? `→ ${name}: ${line}`
					: `→ ${name}: ${line}  (attach: tmux attach -t ${name})`,
			);
		}
	}
}

async function add(args: string[]): Promise<void> {
	const task = args.join(" ").trim();

	if (!task) {
		console.error("usage: aoc add <task>");
		process.exit(1);
	}

	const path = `${process.cwd()}/todo.txt`;

	await appendFile(path, `${task}\n`);
}

async function chat(args: string[]): Promise<void> {
	const [sub, ...rest] = args;
	const url = process.env.AO_CHAT_URL;
	if (!url) {
		console.error(
			"aoc chat: AO_CHAT_URL not set. Run inside an `aoc up` agent, or export AO_CHAT_URL=http://127.0.0.1:<port>.",
		);
		process.exit(1);
	}
	const from = process.env.AO_AGENT_NAME || "anon";

	async function call(
		path: string,
		init?: RequestInit,
	): Promise<Response> {
		try {
			return await fetch(`${url}${path}`, init);
		} catch (e) {
			console.error(`aoc chat: failed to reach ${url}: ${(e as Error).message}`);
			process.exit(1);
		}
	}

	switch (sub) {
		case "send": {
			let to: string | undefined;
			const words = [...rest];
			// support: aoc chat send --to <name> <message...>   or   aoc chat send <message...>
			if (words[0] === "--to" || words[0] === "-t") {
				words.shift();
				to = (words.shift() ?? "").trim();
				if (!to) {
					console.error("usage: aoc chat send --to <agent> <message>");
					process.exit(1);
				}
			}
			const text = words.join(" ").trim();
			if (!text) {
				console.error(
					"usage: aoc chat send [--to <agent>] <message>",
				);
				process.exit(1);
			}
			const res = await call("/send", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ from, text, ...(to ? { to } : {}) }),
			});
			const body = await res.text();
			if (!res.ok) {
				console.error(`aoc chat: send failed (${res.status}): ${body}`);
				process.exit(1);
			}
			console.log(body);
			return;
		}
		case "recv": {
			// flags: --all (include other agents' DMs), --since <N>
			let since = 0;
			let all = false;
			const words = [...rest];
			while (words.length) {
				const w = words[0];
				if (w === "--all" || w === "-a") {
					all = true;
					words.shift();
				} else if (w === "--since" || w === "-s") {
					words.shift();
					since = Number(words.shift() ?? "0") || 0;
				} else {
					// positional: since
					since = Number(words.shift() ?? "0") || 0;
				}
			}
			const params = new URLSearchParams({ since: String(since) });
			if (!all) params.set("for", from);
			const res = await call(`/messages?${params.toString()}`);
			const body = await res.text();
			if (!res.ok) {
				console.error(`aoc chat: recv failed (${res.status}): ${body}`);
				process.exit(1);
			}
			console.log(body);
			return;
		}
		case "peers": {
			const res = await call("/peers");
			const body = await res.text();
			if (!res.ok) {
				console.error(`aoc chat: peers failed (${res.status}): ${body}`);
				process.exit(1);
			}
			console.log(body);
			return;
		}
		case "id": {
			const res = await call("/id");
			console.log(await res.text());
			return;
		}
		default:
			console.error(
				"usage: aoc chat <send [--to <agent>] <message> | recv [--all] [since] | peers | id>",
			);
			process.exit(1);
	}
}

function usage(): void {
	console.log(`usage: aoc <command>

commands:
  up                   start orchestrator (with iroh-gossip chat mesh)
  add <task>           append task to todo.txt
  chat send [--to <agent>] <msg>  broadcast (or DM) a chat message
  chat recv [--all] [since]       fetch messages addressed to me (or all) since cursor
  chat peers           list peers currently in the gossip swarm
  chat id              print this orchestrator's iroh node id + topic

env / files:
  AO_TOPIC, ao-topic.txt   gossip topic name (default: "ao-default")
  ao-peers.txt             newline-separated iroh node ids to bootstrap from
  AO_CHAT_PORT             bind chat http api to this port (default: random)
  ao.txt                   prefix prepended to every agent prompt`);
}
