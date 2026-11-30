import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
	isJsonRpcNotification,
	isJsonRpcResponse,
	type JsonRpcId,
	type JsonRpcMessage,
	type JsonRpcRequest,
	McpError,
	type McpTransport,
} from "@earendil-works/pi-mcp";
import { EVENTS_EXTENSION_ID } from "./events.ts";
import { headerContext, type HeaderDeclaration } from "./headers.ts";

/** Current MCP revision. Events in ChatGPT are defined on this version, not on `initialize`. */
export const PROTOCOL_VERSION = "2026-07-28";

const CLIENT_INFO = { name: "pi-mcp-events", version: "0.1.1" };

export function protocolMeta(): Record<string, unknown> {
	return {
		"io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
		"io.modelcontextprotocol/clientInfo": CLIENT_INFO,
		"io.modelcontextprotocol/clientCapabilities": {
			extensions: { [EVENTS_EXTENSION_ID]: {} },
		},
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface DiscoverResult {
	supportedVersions: string[];
	capabilities: Record<string, unknown>;
	serverInfo?: { name?: string; version?: string };
}

export function parseDiscoverResult(value: unknown): DiscoverResult {
	if (!isRecord(value) || !Array.isArray(value.supportedVersions) || !isRecord(value.capabilities)) {
		throw new Error("Invalid server/discover result");
	}
	const supportedVersions = value.supportedVersions.filter((version): version is string => typeof version === "string");
	if (!supportedVersions.includes(PROTOCOL_VERSION)) {
		throw new Error(`MCP server does not support protocol ${PROTOCOL_VERSION} (supported: ${supportedVersions.join(", ") || "none"})`);
	}
	const serverInfo = isRecord(value.serverInfo) ? { name: stringField(value.serverInfo.name), version: stringField(value.serverInfo.version) } : undefined;
	return { supportedVersions, capabilities: value.capabilities, ...(serverInfo ? { serverInfo } : {}) };
}

function stringField(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

interface Pending {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	cancelTimer?: () => void;
	onAbort: () => void;
	signal?: AbortSignal;
}

interface RpcState {
	nextId: number;
	pending: Map<JsonRpcId, Pending>;
}

/**
 * One MCP connection that speaks `2026-07-28`: `server/discover` first, then every request carries
 * the protocol version in `_meta`. There is no `initialize` handshake.
 */
export class EventSession {
	readonly discover: DiscoverResult;
	private closed = false;

	private readonly transport: McpTransport;
	private readonly state: RpcState;
	private readonly stop: () => void;

	private constructor(transport: McpTransport, discover: DiscoverResult, state: RpcState, stop: () => void) {
		this.transport = transport;
		this.discover = discover;
		this.state = state;
		this.stop = stop;
	}

	static async open(transport: McpTransport, signal?: AbortSignal): Promise<EventSession> {
		await transport.start();
		transport.setProtocolVersion?.(PROTOCOL_VERSION);
		const state: RpcState = { nextId: 1, pending: new Map() };
		let settled = false;
		const stopMessage = transport.onMessage((message) => deliver(state, message));
		const stopClose = transport.onClose(() => failAll(state, new Error("MCP connection closed")));
		try {
			const result = parseDiscoverResult(await send(transport, state, "server/discover", {}, 30_000, signal));
			settled = true;
			return new EventSession(transport, result, state, () => {
				stopMessage();
				stopClose();
			});
		} finally {
			if (!settled) {
				stopMessage();
				stopClose();
				await transport.close();
			}
		}
	}

	onNotification(method: string, listener: (params: unknown) => void): () => void {
		return this.transport.onMessage((message) => {
			if (isJsonRpcNotification(message) && message.method === method) listener(message.params);
		});
	}

	request(
		method: string,
		params: Record<string, unknown> | undefined,
		options: { signal?: AbortSignal; timeoutMs?: number | null; declarations?: readonly HeaderDeclaration[] } = {},
	): Promise<unknown> {
		if (this.closed) return Promise.reject(new Error("MCP connection closed"));
		const timeoutMs = options.timeoutMs === undefined ? 60_000 : options.timeoutMs;
		return send(this.transport, this.state, method, params, timeoutMs, options.signal, options.declarations);
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		this.stop();
		failAll(this.state, new Error("MCP connection closed"));
		await this.transport.close();
	}
}

/** Node clamps `setTimeout` delays above 2^31-1 to 1ms. Chain slices so a long stream wait is real. */
export function armTimeout(ms: number, fn: () => void): () => void {
	const cap = 2_147_483_647;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const schedule = (left: number) => {
		timer = setTimeout(() => {
			if (left > cap) schedule(left - cap);
			else fn();
		}, Math.min(Math.max(left, 0), cap));
	};
	schedule(ms);
	return () => clearTimeout(timer);
}

/**
 * pi-mcp 1.6.0 matches response ids with strict equality. Some servers echo a
 * numeric id as a string (`"1"` for `1`). Map a canonical decimal string back
 * to the integer this client sent. Unreleased pi commit c717e64 does the same
 * inside `McpClient`; this session does not use that client.
 */
export function normalizeOwnRequestId(id: JsonRpcId): JsonRpcId {
	return typeof id === "string" && /^(0|[1-9]\d*)$/.test(id) ? Number(id) : id;
}

function deliver(state: RpcState, message: JsonRpcMessage): void {
	if (!isJsonRpcResponse(message)) return;
	const id = normalizeOwnRequestId(message.id);
	const entry = state.pending.get(id);
	if (!entry) return;
	state.pending.delete(id);
	entry.cancelTimer?.();
	entry.signal?.removeEventListener("abort", entry.onAbort);
	if ("error" in message) entry.reject(new McpError(message.error.code, message.error.message, message.error.data));
	else entry.resolve(message.result);
}

function failAll(state: RpcState, error: Error): void {
	for (const entry of state.pending.values()) {
		entry.cancelTimer?.();
		entry.reject(error);
	}
	state.pending.clear();
}

function send(
	transport: McpTransport,
	state: RpcState,
	method: string,
	params: Record<string, unknown> | undefined,
	timeoutMs: number | null,
	signal?: AbortSignal,
	declarations?: readonly HeaderDeclaration[],
): Promise<unknown> {
	if (signal?.aborted) return Promise.reject(new Error("aborted"));
	const id = state.nextId++;
	const body: JsonRpcRequest = {
		jsonrpc: "2.0",
		id,
		method,
		params: { ...params, _meta: { ...(isRecord(params?._meta) ? params._meta : {}), ...protocolMeta() } },
	};
	const start = (): Promise<unknown> =>
		new Promise((resolve, reject) => {
			const entry: Pending = {
				resolve,
				reject,
				signal,
				cancelTimer:
					timeoutMs === null
						? undefined
						: armTimeout(timeoutMs, () => {
								state.pending.delete(id);
								signal?.removeEventListener("abort", entry.onAbort);
								reject(new Error(`MCP ${method} timed out after ${timeoutMs}ms`));
							}),
				onAbort: () => {
					entry.cancelTimer?.();
					state.pending.delete(id);
					reject(new Error("aborted"));
					const cancel: JsonRpcMessage = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } };
					void transport.send(cancel).catch(() => undefined);
				},
			};
			state.pending.set(id, entry);
			signal?.addEventListener("abort", entry.onAbort, { once: true });
			transport.send(body).catch((error: unknown) => {
				entry.cancelTimer?.();
				state.pending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			});
		});
	// The fetch wrapper reads the store while `transport.send` is awaiting the POST.
	return declarations === undefined ? start() : headerContext.run(declarations, start);
}

/** Names for the events error codes. pi-mcp 1.6.0's `JSON_RPC_ERROR_CODES` stops at `-32603`. */
export const EVENTS_ERROR_CODES = {
	invalidParams: -32602,
	headerMismatch: -32020,
	notFound: -32023,
	forbidden: -32024,
	resourceExhausted: -32025,
	unsupported: -32026,
	callbackEndpointError: -32027,
} as const;

const EVENT_ERROR_NAMES: Record<number, string> = {
	[-32601]: "MethodNotFound",
	[EVENTS_ERROR_CODES.invalidParams]: "InvalidParams",
	[EVENTS_ERROR_CODES.headerMismatch]: "HeaderMismatch",
	[EVENTS_ERROR_CODES.notFound]: "NotFound",
	[EVENTS_ERROR_CODES.forbidden]: "Forbidden",
	[EVENTS_ERROR_CODES.resourceExhausted]: "ResourceExhausted",
	[EVENTS_ERROR_CODES.unsupported]: "Unsupported",
	[EVENTS_ERROR_CODES.callbackEndpointError]: "CallbackEndpointError",
};

export function formatEventsError(error: unknown): string {
	if (error instanceof McpError) {
		const name = EVENT_ERROR_NAMES[error.code];
		const data = error.data === undefined ? "" : ` ${JSON.stringify(error.data)}`;
		return name ? `${name} (${error.code}): ${error.message}${data}` : `${error.message} (${error.code})`;
	}
	return error instanceof Error ? error.message : String(error);
}

/** `whsec_` plus base64 of 32 random bytes. The caller configures the receiver with the same value. */
export function generateWebhookSecret(): string {
	return `whsec_${randomBytes(32).toString("base64")}`;
}

/** `whsec_` plus base64 that decodes to 24–64 bytes. */
export function isWebhookSecret(secret: string): boolean {
	if (!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret)) return false;
	const raw = secret.slice("whsec_".length);
	const decoded = Buffer.from(raw, "base64");
	if (decoded.length < 24 || decoded.length > 64) return false;
	return decoded.toString("base64").replace(/=+$/, "") === raw.replace(/=+$/, "");
}

export function signWebhook(secret: string, id: string, timestamp: string, body: string): string {
	const key = Buffer.from(secret.slice("whsec_".length), "base64");
	const mac = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
	return `v1,${mac}`;
}

export function verifyWebhook(secret: string, headers: { id?: string; timestamp?: string; signature?: string }, body: string, nowMs = Date.now()): boolean {
	const { id, timestamp, signature } = headers;
	if (!id || !timestamp || !signature || !isWebhookSecret(secret)) return false;
	const seconds = Number(timestamp);
	if (!Number.isFinite(seconds) || Math.abs(nowMs / 1000 - seconds) > 5 * 60) return false;
	const expected = signWebhook(secret, id, timestamp, body);
	return signature.split(" ").some((part) => part.length === expected.length && timingSafeEqual(Buffer.from(part), Buffer.from(expected)));
}

/** How many `webhook-id` values a receiver keeps. A repeat inside the window is a retry, answered `200` and not forwarded. */
export const WEBHOOK_ID_WINDOW = 1000;

export interface WebhookInbox {
	ids: string[];
	events: Record<string, string[]>;
}

export function createWebhookInbox(): WebhookInbox {
	return { ids: [], events: {} };
}

export type WebhookForward =
	| { type: "event"; eventId: string; subscriptionId?: string; cursor: string | null }
	| { type: "gap"; cursor: string | null }
	| { type: "terminated"; error: { code: number; message: string; data?: unknown } };

/**
 * Response to one callback POST. Missing Standard Webhooks headers are `400`.
 * A bad signature or a timestamp older than five minutes is `401`. Verification
 * echoes the challenge and is not forwarded. `gap` and `terminated` are
 * classified so the caller can forward them. Pass one inbox for the life of
 * the receiver to dedupe `webhook-id` and, within one `X-MCP-Subscription-Id`,
 * `eventId`.
 */
export function callbackResponse(
	secret: string,
	headers: { id?: string; timestamp?: string; signature?: string; subscriptionId?: string },
	body: string,
	nowMs = Date.now(),
	inbox?: WebhookInbox,
): { status: number; body: string; duplicate?: boolean; forward?: WebhookForward } {
	if (!headers.id || !headers.timestamp || !headers.signature) return { status: 400, body: "" };
	if (!verifyWebhook(secret, headers, body, nowMs)) return { status: 401, body: "" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return { status: 400, body: "" };
	}
	if (rememberWebhookId(inbox, headers.id)) return { status: 200, body: "", duplicate: true };
	if (isRecord(parsed) && parsed.type === "verification" && typeof parsed.challenge === "string") {
		return { status: 200, body: JSON.stringify({ challenge: parsed.challenge }) };
	}
	const forward = classifyWebhook(parsed, headers.subscriptionId);
	if (forward?.type === "event" && rememberEventId(inbox, headers.subscriptionId, forward.eventId)) {
		return { status: 200, body: "", duplicate: true };
	}
	return { status: 200, body: "", ...(forward ? { forward } : {}) };
}

function rememberWebhookId(inbox: WebhookInbox | undefined, id: string): boolean {
	if (!inbox) return false;
	if (inbox.ids.includes(id)) return true;
	inbox.ids.push(id);
	if (inbox.ids.length > WEBHOOK_ID_WINDOW) inbox.ids.shift();
	return false;
}

function rememberEventId(inbox: WebhookInbox | undefined, subscriptionId: string | undefined, eventId: string): boolean {
	if (!inbox || !subscriptionId) return false;
	const seen = inbox.events[subscriptionId] ?? [];
	if (seen.includes(eventId)) return true;
	seen.push(eventId);
	inbox.events[subscriptionId] = seen;
	return false;
}

function classifyWebhook(parsed: unknown, subscriptionId: string | undefined): WebhookForward | undefined {
	if (!isRecord(parsed)) return undefined;
	if (parsed.type === "gap") {
		const cursor = parsed.cursor === null || typeof parsed.cursor === "string" ? parsed.cursor : null;
		return { type: "gap", cursor };
	}
	if (parsed.type === "terminated" && isRecord(parsed.error) && typeof parsed.error.code === "number" && typeof parsed.error.message === "string") {
		return {
			type: "terminated",
			error: {
				code: parsed.error.code,
				message: parsed.error.message,
				...(parsed.error.data === undefined ? {} : { data: parsed.error.data }),
			},
		};
	}
	if (typeof parsed.eventId === "string") {
		const cursor = parsed.cursor === null || typeof parsed.cursor === "string" ? parsed.cursor : null;
		return { type: "event", eventId: parsed.eventId, ...(subscriptionId ? { subscriptionId } : {}), cursor };
	}
	return undefined;
}


