import { JSON_RPC_ERROR_CODES, McpError } from "@earendil-works/pi-mcp";
import { type HeaderDeclaration, scanHeaderAnnotations } from "./headers.ts";
import type { EventSession } from "./wire.ts";

export interface EventTypeInfo {
	name: string;
	description?: string;
	delivery: string[];
	inputSchema?: Record<string, unknown>;
	payloadSchema?: Record<string, unknown>;
	/** Valid `x-mcp-header` annotations. Empty when the transport is not HTTP. */
	headerDeclarations?: HeaderDeclaration[];
}

export interface EventOccurrence {
	eventId: string;
	name: string;
	timestamp: string;
	data: Record<string, unknown>;
	cursor?: string | null;
}

/** SEP-3415 extension identifier. The legacy top-level `events` capability is not this key. */
export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";

const DELIVERY = new Set(["poll", "push", "webhook"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseEventType(value: unknown): EventTypeInfo | undefined {
	if (!isRecord(value) || typeof value.name !== "string" || !value.name) return undefined;
	const delivery = Array.isArray(value.delivery) ? value.delivery.filter((mode): mode is string => typeof mode === "string" && DELIVERY.has(mode)) : [];
	return {
		name: value.name,
		...(typeof value.description === "string" ? { description: value.description } : {}),
		delivery,
		...(isRecord(value.inputSchema) ? { inputSchema: value.inputSchema } : {}),
		...(isRecord(value.payloadSchema) ? { payloadSchema: value.payloadSchema } : {}),
	};
}

export function parseEventOccurrence(value: unknown): EventOccurrence | undefined {
	if (!isRecord(value) || typeof value.eventId !== "string" || typeof value.name !== "string" || typeof value.timestamp !== "string" || !isRecord(value.data)) {
		return undefined;
	}
	const cursor = value.cursor;
	return {
		eventId: value.eventId,
		name: value.name,
		timestamp: value.timestamp,
		data: value.data,
		...(cursor === undefined ? {} : { cursor: cursor === null || typeof cursor === "string" ? cursor : undefined }),
	};
}

/**
 * SEP-3415 puts the identifier in `capabilities.extensions`. Prototypes advertised a top-level
 * `events` key; that key is not part of the extension, and it is still accepted.
 */
export function serverOffersEvents(capabilities: Record<string, unknown> | undefined): boolean {
	if (!capabilities) return false;
	const extensions = capabilities.extensions;
	if (isRecord(extensions) && EVENTS_EXTENSION_ID in extensions) return true;
	return "events" in capabilities;
}

/**
 * Keep a listed event type. On HTTP, an `inputSchema` whose `x-mcp-header`
 * annotations break the transport rules is excluded and a warning is logged.
 * Stdio carries no headers, so those annotations are ignored.
 */
export function acceptEventType(value: unknown, http: boolean): EventTypeInfo | undefined {
	const parsed = parseEventType(value);
	if (!parsed || parsed.delivery.length === 0) return undefined;
	const scan = scanHeaderAnnotations(parsed.inputSchema);
	if (!scan.ok) {
		if (!http) return parsed;
		console.warn(`[pi-mcp-events] excluding event type '${parsed.name}' from events/list: invalid x-mcp-header declaration — ${scan.reason}`);
		return undefined;
	}
	if (http && scan.declarations.length > 0) parsed.headerDeclarations = scan.declarations;
	return parsed;
}

/** Follow `events/list` pages. Method-not-found means the server has no events. */
export async function listEventTypes(session: EventSession, signal?: AbortSignal, options?: { http?: boolean }): Promise<EventTypeInfo[]> {
	if (!serverOffersEvents(session.discover.capabilities)) return [];
	const http = options?.http === true;
	const types: EventTypeInfo[] = [];
	const seen = new Set<string>();
	let cursor: string | undefined;
	for (let page = 0; page < 1000; page++) {
		let result: unknown;
		try {
			result = await session.request("events/list", cursor === undefined ? {} : { cursor }, { signal });
		} catch (error) {
			if (error instanceof McpError && error.code === JSON_RPC_ERROR_CODES.methodNotFound) return [];
			throw error;
		}
		if (!isRecord(result) || !Array.isArray(result.events)) throw new Error("Invalid events/list result");
		for (const entry of result.events) {
			const parsed = acceptEventType(entry, http);
			if (!parsed) continue;
			types.push(parsed);
		}
		const next = result.nextCursor;
		if (typeof next !== "string" || next === "" || seen.has(next)) return types;
		seen.add(next);
		cursor = next;
	}
	throw new Error("events/list exceeded 1000 pages");
}


