import { Iroh } from "@number0/iroh";

export interface ChatMessage {
	id: string;
	ts: number;
	from: string;
	text: string;
	/** Recipient agent name. Omitted/empty means broadcast to all agents. */
	to?: string;
}

export interface ChatNode {
	nodeId: string;
	url: string;
	port: number;
	topic: string;
	shutdown: () => Promise<void>;
	/** Subscribe to every message accepted into the local log (own sends + gossip recvs). Returns an unsubscribe fn. */
	subscribe: (handler: (m: ChatMessage) => void) => () => void;
}

function topicBytes(topic: string): number[] {
	const hasher = new Bun.CryptoHasher("sha256");
	hasher.update(topic);
	return Array.from(hasher.digest());
}

export async function startChat(opts: {
	topic: string;
	bootstrap: string[];
	port?: number;
	host?: string;
	onLog?: (line: string) => void;
}): Promise<ChatNode> {
	const log = opts.onLog ?? (() => {});
	const node = await Iroh.memory();
	const nodeId = node.node.endpoint().nodeId();

	const messages: ChatMessage[] = [];
	const seen = new Set<string>();
	const peers = new Set<string>();

	type Listener = (m: ChatMessage, idx: number) => void;
	const listeners = new Set<Listener>();

	function record(m: ChatMessage): number | null {
		if (!m.id || seen.has(m.id)) return null;
		seen.add(m.id);
		messages.push(m);
		const idx = messages.length - 1;
		for (const l of listeners) {
			try {
				l(m, idx);
			} catch {}
		}
		return idx;
	}

	const sender = await node.gossip.subscribe(
		topicBytes(opts.topic),
		opts.bootstrap,
		(err, msg) => {
			if (err) {
				log(`gossip error: ${err.message}`);
				return;
			}
			if (msg.neighborUp) {
				peers.add(msg.neighborUp);
				log(`peer joined: ${msg.neighborUp.slice(0, 12)}…`);
				return;
			}
			if (msg.neighborDown) {
				peers.delete(msg.neighborDown);
				log(`peer left:   ${msg.neighborDown.slice(0, 12)}…`);
				return;
			}
			if (msg.joined) {
				for (const p of msg.joined) peers.add(p);
				log(`joined swarm (${msg.joined.length} peer(s))`);
				return;
			}
			if (msg.received) {
				try {
					const bytes = Uint8Array.from(msg.received.content);
					const m = JSON.parse(new TextDecoder().decode(bytes)) as ChatMessage;
					if (record(m) === null) return;
					log(`← ${m.from}${m.to ? ` @${m.to}` : ""}: ${m.text}`);
				} catch (e) {
					log(`bad message: ${(e as Error).message}`);
				}
			}
		},
	);

	async function publish(
		from: string,
		text: string,
		to?: string,
	): Promise<ChatMessage> {
		const m: ChatMessage = {
			id: Array.from(crypto.getRandomValues(new Uint8Array(12)))
				.map((b) => b.toString(16).padStart(2, "0"))
				.join(""),
			ts: Date.now(),
			from,
			text,
			...(to ? { to } : {}),
		};
		record(m);
		const bytes = new TextEncoder().encode(JSON.stringify(m));
		await sender.broadcast(Array.from(bytes));
		log(`→ ${m.from}${m.to ? ` @${m.to}` : ""}: ${m.text}`);
		return m;
	}

	const port = opts.port ?? 0;
	const host = opts.host ?? "127.0.0.1";

	const server = Bun.serve({
		port,
		hostname: host,
		async fetch(req) {
			try {
				const url = new URL(req.url);
				if (req.method === "GET" && url.pathname === "/id") {
					return Response.json({ nodeId, topic: opts.topic });
				}
				if (req.method === "GET" && url.pathname === "/peers") {
					return Response.json({ peers: [...peers] });
				}
				if (req.method === "GET" && url.pathname === "/messages") {
					const since = Number(url.searchParams.get("since") ?? "0") || 0;
					const forAgent = url.searchParams.get("for") ?? "";
					const includeBroadcast =
						url.searchParams.get("broadcast") !== "false";
					const slice = messages.slice(since).filter((m) => {
						if (!forAgent) return true;
						if (!m.to) return includeBroadcast; // broadcast
						return m.to === forAgent || m.from === forAgent;
					});
					return Response.json({
						messages: slice,
						// Cursor advances past the whole log, not just filtered slice,
						// so the next poll resumes from the same point regardless of filter.
						next: messages.length,
					});
				}
				if (req.method === "GET" && url.pathname === "/events") {
					const since0 = Number(url.searchParams.get("since") ?? "0") || 0;
					const lastEventIdHeader = req.headers.get("last-event-id") ?? "";
					const lastEventId = Number(lastEventIdHeader);
					const startFrom =
						Number.isFinite(lastEventId) && lastEventId > 0
							? lastEventId
							: since0;
					const forAgent = url.searchParams.get("for") ?? "";
					const includeBroadcast =
						url.searchParams.get("broadcast") !== "false";
					const matches = (m: ChatMessage): boolean => {
						if (!forAgent) return true;
						if (!m.to) return includeBroadcast;
						return m.to === forAgent || m.from === forAgent;
					};

					const enc = new TextEncoder();
					let listener: Listener | null = null;
					let heartbeat: ReturnType<typeof setInterval> | null = null;

					const stream = new ReadableStream<Uint8Array>({
						start(controller) {
							// Replay any backlog the client missed.
							for (let i = startFrom; i < messages.length; i++) {
								const m = messages[i];
								if (!m || !matches(m)) continue;
								controller.enqueue(
									enc.encode(
										`id: ${i + 1}\ndata: ${JSON.stringify(m)}\n\n`,
									),
								);
							}
							// Subscribe to future messages.
							listener = (m, idx) => {
								if (!matches(m)) return;
								try {
									controller.enqueue(
										enc.encode(
											`id: ${idx + 1}\ndata: ${JSON.stringify(m)}\n\n`,
										),
									);
								} catch {}
							};
							listeners.add(listener);
							// Periodic comment frame keeps idle connections alive through proxies.
							heartbeat = setInterval(() => {
								try {
									controller.enqueue(enc.encode(`: ping\n\n`));
								} catch {}
							}, 15000);

							const onAbort = () => {
								if (listener) listeners.delete(listener);
								if (heartbeat) clearInterval(heartbeat);
								try {
									controller.close();
								} catch {}
							};
							req.signal.addEventListener("abort", onAbort, { once: true });
						},
						cancel() {
							if (listener) listeners.delete(listener);
							if (heartbeat) clearInterval(heartbeat);
						},
					});

					return new Response(stream, {
						headers: {
							"content-type": "text/event-stream",
							"cache-control": "no-cache, no-transform",
							connection: "keep-alive",
							"x-accel-buffering": "no",
						},
					});
				}
				if (req.method === "POST" && url.pathname === "/send") {
					const body = await req.text();
					let parsed: { from?: string; text?: string; to?: string };
					try {
						parsed = body ? JSON.parse(body) : {};
					} catch {
						return new Response("invalid json", { status: 400 });
					}
					const from = (parsed.from ?? "").trim() || "unknown";
					const text = (parsed.text ?? "").toString();
					const to = (parsed.to ?? "").trim() || undefined;
					if (!text.trim()) {
						return new Response("empty text", { status: 400 });
					}
					const m = await publish(from, text, to);
					return Response.json(m);
				}
				return new Response("not found", { status: 404 });
			} catch (e) {
				return new Response(`error: ${(e as Error).message}`, {
					status: 500,
				});
			}
		},
	});

	const boundPort = server.port ?? port;

	return {
		nodeId,
		port: boundPort,
		url: `http://${host}:${boundPort}`,
		topic: opts.topic,
		subscribe(handler) {
			const wrap: Listener = (m) => handler(m);
			listeners.add(wrap);
			return () => {
				listeners.delete(wrap);
			};
		},
		shutdown: async () => {
			try {
				await sender.close();
			} catch {}
			try {
				await server.stop();
			} catch {}
			try {
				await node.node.shutdown();
			} catch {}
		},
	};
}
