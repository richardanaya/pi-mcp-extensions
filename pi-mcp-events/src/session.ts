import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { McpError, StdioTransport, StreamableHttpTransport } from "@earendil-works/pi-mcp";
import { resolveAuth } from "./auth.ts";
import { EVENTS_EXTENSION_ID, type EventOccurrence, type EventTypeInfo, listEventTypes, parseEventOccurrence, serverOffersEvents } from "./events.ts";
import { fetchWithEventRouting, HEADER_MISMATCH, type HeaderDeclaration } from "./headers.ts";
import { armTimeout, EventSession, formatEventsError } from "./wire.ts";
import { expandEnv, isHttpServer, type DiscoveredServer, type ServerConfig } from "./servers.ts";

export interface ServerScan {
	server: string;
	source: DiscoveredServer["source"];
	auth: string;
	events?: EventTypeInfo[];
	error?: string;
}

function authLabel(mode: { mode: string; provider?: string }): string {
	return mode.mode === "provider" && mode.provider ? `provider:${mode.provider}` : mode.mode;
}

function expandHome(value: string): string {
	if (value === "~") return homedir();
	if (value.startsWith("~/")) return resolve(homedir(), value.slice(2));
	return value;
}

async function openServer(
	server: DiscoveredServer,
	cwd: string,
	agentDirectory: string,
	providerToken: (provider: string) => Promise<string | undefined>,
	signal?: AbortSignal,
): Promise<{ session: EventSession; auth: string; close: () => Promise<void> }> {
	const resolved = await resolveAuth(server.name, server.config, providerToken, join(agentDirectory, "mcp-auth.json"));
	if (resolved.mode.mode === "needs-sign-in") {
		throw new Error(`MCP server "${server.name}" requires sign-in. Run /mcp to sign in.`);
	}
	if (resolved.mode.mode === "provider" && !resolved.headers?.Authorization) {
		throw new Error(`MCP server "${server.name}" has no token for /login provider "${resolved.mode.provider}".`);
	}
	const transport = isHttpServer(server.config)
		? new StreamableHttpTransport({
				url: server.config.url,
				fetch: fetchWithEventRouting(),
				...(resolved.headers ? { headers: resolved.headers } : {}),
				...(resolved.authProvider ? { authProvider: resolved.authProvider } : {}),
			})
		: new StdioTransport({
				command: expandHome(expandEnv(server.config.command)),
				args: server.config.args?.map((arg) => expandHome(expandEnv(arg))),
				cwd: resolve(cwd, expandHome(server.config.cwd ?? ".")),
				...(resolved.env ? { env: resolved.env } : {}),
				stderr: "pipe",
			});
	const session = await EventSession.open(transport, signal);
	if (signal?.aborted) {
		await session.close();
		throw new Error("aborted");
	}
	return { session, auth: authLabel(resolved.mode), close: () => session.close() };
}

export async function scanServer(
	server: DiscoveredServer,
	cwd: string,
	agentDirectory: string,
	providerToken: (provider: string) => Promise<string | undefined>,
	signal?: AbortSignal,
): Promise<ServerScan> {
	if (!server.enabled) return { server: server.name, source: server.source, auth: "disabled" };
	try {
		const opened = await openServer(server, cwd, agentDirectory, providerToken, signal);
		try {
			const events = await listEventTypes(opened.session, signal, { http: isHttpServer(server.config) });
			return { server: server.name, source: server.source, auth: opened.auth, events };
		} finally {
			await opened.close();
		}
	} catch (error) {
		return {
			server: server.name,
			source: server.source,
			auth: "unknown",
			error: formatEventsError(error),
		};
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface PollResult {
	events: EventOccurrence[];
	cursor: string | null;
	truncated: boolean;
	hasMore: boolean;
	/** Server recommendation, unchanged. */
	nextPollMs?: number;
	/** How long the caller should wait before the next poll. `0` when `hasMore` is true. */
	waitMs: number;
}

/** Clients SHOULD not poll faster than this, so a server cannot induce a tight loop. */
export const POLL_FLOOR_MS = 1000;

export function pollWaitMs(hasMore: boolean, nextPollMs: number | undefined): number {
	if (hasMore) return 0;
	return Math.max(nextPollMs ?? 0, POLL_FLOOR_MS);
}

/** Drop a repeated `eventId` inside one subscription's result. The same id on another subscription is kept. */
export function dedupeOccurrences(events: readonly EventOccurrence[]): EventOccurrence[] {
	const seen = new Set<string>();
	const kept: EventOccurrence[] = [];
	for (const event of events) {
		if (seen.has(event.eventId)) continue;
		seen.add(event.eventId);
		kept.push(event);
	}
	return kept;
}

/** One `events/poll`. The caller repeats it: immediately when `hasMore` is true, otherwise after `nextPollMs`. */
export async function pollEvents(
	server: DiscoveredServer,
	cwd: string,
	agentDirectory: string,
	providerToken: (provider: string) => Promise<string | undefined>,
	params: { name: string; arguments?: Record<string, unknown>; cursor?: string | null; maxEvents?: number; maxAgeMs?: number; declarations?: readonly HeaderDeclaration[] },
	signal?: AbortSignal,
): Promise<PollResult> {
	const opened = await openServer(server, cwd, agentDirectory, providerToken, signal);
	try {
		const result = await callEvent(
			opened.session,
			isHttpServer(server.config),
			"events/poll",
			{
				name: params.name,
				...(params.arguments ? { arguments: params.arguments } : {}),
				cursor: params.cursor ?? null,
				...(params.maxEvents === undefined ? {} : { maxEvents: params.maxEvents }),
				...(params.maxAgeMs === undefined ? {} : { maxAgeMs: params.maxAgeMs }),
			},
			{ signal, timeoutMs: (server.config.timeout ?? 60) * 1000, declarations: params.declarations },
			params.name,
		);
		if (!isRecord(result) || !Array.isArray(result.events)) throw new Error("Invalid events/poll result");
		const events: EventOccurrence[] = [];
		for (const entry of result.events) {
			const parsed = parseEventOccurrence(entry);
			if (!parsed) throw new Error("Invalid event in events/poll");
			events.push(parsed);
		}
		const cursor = result.cursor === null || result.cursor === undefined ? null : result.cursor;
		if (cursor !== null && typeof cursor !== "string") throw new Error("Invalid events/poll cursor");
		const hasMore = result.hasMore === true;
		const nextPollMs = typeof result.nextPollMs === "number" ? result.nextPollMs : undefined;
		return {
			events: dedupeOccurrences(events),
			cursor,
			truncated: result.truncated === true,
			hasMore,
			...(nextPollMs === undefined ? {} : { nextPollMs }),
			waitMs: pollWaitMs(hasMore, nextPollMs),
		};
	} finally {
		await opened.close();
	}
}

/** Read one `events/stream` until `maxEvents`, an optional `waitMs`, or abort, then cancel it. Heartbeats advance the cursor. No wait means the stream stays open until enough events arrive or the caller aborts. */
export async function readEventStream(
	server: DiscoveredServer,
	cwd: string,
	agentDirectory: string,
	providerToken: (provider: string) => Promise<string | undefined>,
	params: { name: string; arguments?: Record<string, unknown>; cursor?: string | null; maxAgeMs?: number; maxEvents?: number; waitMs?: number; declarations?: readonly HeaderDeclaration[] },
	signal?: AbortSignal,
): Promise<StreamResult> {
	const opened = await openServer(server, cwd, agentDirectory, providerToken, signal);
	const events: EventOccurrence[] = [];
	const seen = new Set<string>();
	let cursor: string | null = params.cursor ?? null;
	let truncated = false;
	let ended: StreamResult["ended"];
	let reconnected = false;
	const http = isHttpServer(server.config);
	const readOnce = async (from: string | null): Promise<"dead" | "done"> => {
		const stop = new AbortController();
		const onAbort = () => stop.abort();
		signal?.addEventListener("abort", onAbort);
		const cancelWait = params.waitMs === undefined ? undefined : armTimeout(params.waitMs, () => stop.abort());
		let heartbeatMs = 30_000;
		let lastMessage = Date.now();
		let dead = false;
		const touch = () => {
			lastMessage = Date.now();
		};
		const takeCursor = (payload: unknown) => {
			touch();
			if (!isRecord(payload)) return;
			if (typeof payload.cursor === "string") cursor = payload.cursor;
			else if (payload.cursor === null) cursor = null;
		};
		const offEvent = opened.session.onNotification("notifications/events/event", (payload) => {
			touch();
			const parsed = parseEventOccurrence(payload);
			if (!parsed || seen.has(parsed.eventId)) return;
			seen.add(parsed.eventId);
			events.push(parsed);
			if (parsed.cursor !== undefined) cursor = parsed.cursor ?? null;
			if (params.maxEvents !== undefined && events.length >= params.maxEvents) stop.abort();
		});
		const offActive = opened.session.onNotification("notifications/events/active", (payload) => {
			takeCursor(payload);
			if (!isRecord(payload)) return;
			if (payload.truncated === true) truncated = true;
			if (typeof payload.heartbeatMs === "number" && payload.heartbeatMs > 0) heartbeatMs = payload.heartbeatMs;
		});
		const offHeartbeat = opened.session.onNotification("notifications/events/heartbeat", takeCursor);
		const offTerminated = opened.session.onNotification("notifications/events/terminated", (payload) => {
			touch();
			ended = { reason: "terminated", error: notificationError(payload) };
			stop.abort();
		});
		const offError = opened.session.onNotification("notifications/events/error", (payload) => {
			touch();
			ended = { reason: "error", error: notificationError(payload) };
			stop.abort();
		});
		const watch = setInterval(() => {
			if (Date.now() - lastMessage < heartbeatMs * 3) return;
			dead = true;
			ended = { reason: "dead" };
			stop.abort();
		}, 1000);
		watch.unref?.();
		try {
			const pending = callEvent(
				opened.session,
				http,
				"events/stream",
				{
					name: params.name,
					...(params.arguments ? { arguments: params.arguments } : {}),
					cursor: from,
					...(params.maxAgeMs === undefined ? {} : { maxAgeMs: params.maxAgeMs }),
				},
				{ signal: stop.signal, timeoutMs: params.waitMs === undefined ? null : params.waitMs + 5_000, declarations: params.declarations },
				params.name,
			);
			try {
				await pending;
			} catch (error) {
				if (dead) return "dead";
				if (!stop.signal.aborted && !signal?.aborted) throw error;
			}
			return dead ? "dead" : "done";
		} finally {
			clearInterval(watch);
			cancelWait?.();
			signal?.removeEventListener("abort", onAbort);
			offEvent();
			offActive();
			offHeartbeat();
			offTerminated();
			offError();
		}
	};
	try {
		const first = await readOnce(params.cursor ?? null);
		const room = params.maxEvents === undefined || events.length < params.maxEvents;
		if (first === "dead" && room && !signal?.aborted && ended?.reason === "dead") {
			await waitJitter(signal);
			if (!signal?.aborted) {
				reconnected = true;
				ended = undefined;
				await readOnce(cursor);
			}
		}
		return { events, cursor, truncated, ...(ended ? { ended } : {}), ...(reconnected ? { reconnected: true } : {}) };
	} finally {
		await opened.close();
	}
}

export async function subscribeWebhook(
	server: DiscoveredServer,
	cwd: string,
	agentDirectory: string,
	providerToken: (provider: string) => Promise<string | undefined>,
	params: {
		name: string;
		arguments?: Record<string, unknown>;
		url: string;
		secret: string;
		cursor?: string | null;
		ttlMs?: number | null;
		unsubscribe?: boolean;
		declarations?: readonly HeaderDeclaration[];
	},
	signal?: AbortSignal,
): Promise<unknown> {
	const opened = await openServer(server, cwd, agentDirectory, providerToken, signal);
	try {
		const http = isHttpServer(server.config);
		if (params.unsubscribe) {
			return await callEvent(
				opened.session,
				http,
				"events/unsubscribe",
				{
					name: params.name,
					...(params.arguments ? { arguments: params.arguments } : {}),
					delivery: { mode: "webhook", url: params.url },
				},
				{ signal, declarations: params.declarations },
				params.name,
			);
		}
		return await callEvent(
			opened.session,
			http,
			"events/subscribe",
			{
				name: params.name,
				...(params.arguments ? { arguments: params.arguments } : {}),
				delivery: { mode: "webhook", url: params.url, secret: params.secret },
				cursor: params.cursor ?? null,
				...(params.ttlMs === undefined ? {} : { ttlMs: params.ttlMs }),
			},
			{ signal, declarations: params.declarations },
			params.name,
		);
	} finally {
		await opened.close();
	}
}

export function serverConfigSummary(config: ServerConfig): string {
	return isHttpServer(config) ? config.url : config.command;
}

export interface StreamResult {
	events: EventOccurrence[];
	cursor: string | null;
	truncated: boolean;
	ended?: { reason: "terminated" | "error" | "dead"; error?: { code: number; message: string; data?: unknown } };
	reconnected?: boolean;
}

export async function callEvent(
	session: EventSession,
	http: boolean,
	method: string,
	params: Record<string, unknown>,
	options: { signal?: AbortSignal; timeoutMs?: number | null; declarations?: readonly HeaderDeclaration[] },
	name: string,
): Promise<unknown> {
	if (!serverOffersEvents(session.discover.capabilities)) {
		throw new Error(`MCP server does not advertise ${EVENTS_EXTENSION_ID}`);
	}
	try {
		return await session.request(method, params, options);
	} catch (error) {
		if (!http || !(error instanceof McpError) || error.code !== HEADER_MISMATCH) throw error;
		const types = await listEventTypes(session, options.signal, { http: true });
		const declarations = types.find((type) => type.name === name)?.headerDeclarations ?? [];
		return await session.request(method, params, { ...options, declarations });
	}
}

function notificationError(payload: unknown): { code: number; message: string; data?: unknown } | undefined {
	if (!isRecord(payload) || !isRecord(payload.error) || typeof payload.error.code !== "number" || typeof payload.error.message !== "string") return undefined;
	return {
		code: payload.error.code,
		message: payload.error.message,
		...(payload.error.data === undefined ? {} : { data: payload.error.data }),
	};
}

function waitJitter(signal?: AbortSignal): Promise<void> {
	const ms = 200 + Math.floor(Math.random() * 801);
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				resolve();
			},
			{ once: true },
		);
	});
}
