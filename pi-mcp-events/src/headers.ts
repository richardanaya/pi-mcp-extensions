import { AsyncLocalStorage } from "node:async_hooks";
import type { McpFetch } from "@earendil-works/pi-mcp";

/**
 * SEP-3415 (Final) "Streamable HTTP: Routing Headers", published in the Beta
 * events spec. `Mcp-Name`, `Mcp-Param-{Name}`, and the Base64 sentinel
 * encoding are the 2026-07-28 Streamable HTTP transport (SEP-2243).
 */
export const HEADER_MISMATCH = -32020;

/** Methods whose `params.name` must be mirrored into `Mcp-Name`. `events/list` is not one of them. */
export const NAME_HEADER_METHODS = new Set(["events/poll", "events/stream", "events/subscribe", "events/unsubscribe"]);

/** Declarations for one `events/*` call, read by the fetch wrapper while the request is in flight. */
export const headerContext = new AsyncLocalStorage<readonly HeaderDeclaration[]>();

/** RFC 9110 `tchar`, the HTTP field-name token. */
const TCHAR = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const FORBIDDEN_KEYS = [
	"items",
	"prefixItems",
	"contains",
	"oneOf",
	"anyOf",
	"allOf",
	"not",
	"if",
	"then",
	"else",
	"dependentSchemas",
	"patternProperties",
	"additionalProperties",
	"unevaluatedProperties",
	"$ref",
	"$defs",
	"definitions",
] as const;

export interface HeaderDeclaration {
	path: string[];
	header: string;
	type: "string" | "integer" | "boolean";
}

export type HeaderScan = { ok: true; declarations: HeaderDeclaration[] } | { ok: false; reason: string };

const SENTINEL_PREFIX = "=?base64?";
const SENTINEL_SUFFIX = "?=";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A header value is plain when every character is visible ASCII or an internal
 * space, it has no leading or trailing whitespace, and it is not the Base64
 * sentinel pattern. Anything else is encoded.
 */
export function isPlainHeaderValue(value: string): boolean {
	if (value.length === 0) return false;
	if (value.startsWith(" ") || value.endsWith(" ") || value.startsWith("\t") || value.endsWith("\t")) return false;
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code < 0x20 || code > 0x7e) return false;
	}
	return !(value.startsWith(SENTINEL_PREFIX) && value.endsWith(SENTINEL_SUFFIX));
}

/** SEP-2243 value encoding: plain ASCII, or `=?base64?{utf8-base64}?=`. */
export function encodeMcpHeaderValue(value: string): string {
	if (isPlainHeaderValue(value)) return value;
	return `${SENTINEL_PREFIX}${Buffer.from(value, "utf8").toString("base64")}${SENTINEL_SUFFIX}`;
}

/**
 * Set `Mcp-Method` on a JSON-RPC request. Set `Mcp-Name` to `params.name` for
 * the four event methods that carry a name, using the sentinel encoding when
 * the name is not a safe header value. Remove `Mcp-Name` on every other
 * request, including `events/list` and `server/discover`.
 *
 * `declarations` are the event type's `x-mcp-header` annotations. Each one
 * with a value in `params.arguments` becomes `Mcp-Param-{Name}`. Stale
 * `Mcp-Param-*` headers are removed first. A null or missing value omits the
 * header.
 */
export function applyRoutingHeaders(headers: Headers, message: unknown, declarations?: readonly HeaderDeclaration[]): void {
	if (!isRecord(message) || typeof message.method !== "string" || !("id" in message)) return;
	headers.set("Mcp-Method", message.method);
	for (const key of [...headers.keys()]) {
		if (key.toLowerCase().startsWith("mcp-param-")) headers.delete(key);
	}
	const params = isRecord(message.params) ? message.params : undefined;
	const name = params && typeof params.name === "string" ? params.name : undefined;
	if (!NAME_HEADER_METHODS.has(message.method) || name === undefined) {
		headers.delete("Mcp-Name");
		return;
	}
	headers.set("Mcp-Name", encodeMcpHeaderValue(name));
	const args = params && "arguments" in params ? params.arguments : undefined;
	for (const [header, value] of Object.entries(buildParamHeaders(declarations ?? [], args))) headers.set(header, value);
}

/**
 * Walk `inputSchema` the way the Streamable HTTP transport walks a tool schema.
 * Annotations must sit on string, integer, or boolean properties reached only
 * through `properties`. Anything else makes the event type invalid on HTTP.
 */
export function scanHeaderAnnotations(schema: unknown): HeaderScan {
	if (schema === undefined) return { ok: true, declarations: [] };
	if (!isRecord(schema)) return { ok: false, reason: "inputSchema is not an object" };
	const declarations: HeaderDeclaration[] = [];
	const seen = new Map<string, string>();
	const annotated = new Set<object>();
	const walked = walkProperties(schema, [], declarations, seen, annotated);
	if (walked) return { ok: false, reason: walked };
	const stray = findStrayAnnotation(schema, annotated, new Set());
	if (stray) return { ok: false, reason: stray };
	return { ok: true, declarations };
}

export function buildParamHeaders(declarations: readonly HeaderDeclaration[], args: unknown): Record<string, string> {
	const headers: Record<string, string> = {};
	for (const declaration of declarations) {
		const value = valueAt(args, declaration.path);
		if (value === undefined || value === null) continue;
		const encoded = encodeParam(declaration, value);
		if (encoded === undefined) continue;
		headers[`Mcp-Param-${declaration.header}`] = encoded;
	}
	return headers;
}

function walkProperties(
	node: unknown,
	path: string[],
	declarations: HeaderDeclaration[],
	seen: Map<string, string>,
	annotated: Set<object>,
): string | undefined {
	if (!isRecord(node)) return undefined;
	if (path.length > 0 && "x-mcp-header" in node) {
		const reason = takeAnnotation(node, path, declarations, seen, annotated);
		if (reason) return reason;
	}
	const properties = node.properties;
	if (!isRecord(properties)) return undefined;
	for (const [name, child] of Object.entries(properties)) {
		const reason = walkProperties(child, [...path, name], declarations, seen, annotated);
		if (reason) return reason;
	}
	return undefined;
}

function takeAnnotation(
	node: Record<string, unknown>,
	path: string[],
	declarations: HeaderDeclaration[],
	seen: Map<string, string>,
	annotated: Set<object>,
): string | undefined {
	const header = node["x-mcp-header"];
	if (typeof header !== "string" || header.length === 0) return "x-mcp-header is empty or not a string";
	if (!TCHAR.test(header)) return `x-mcp-header ${JSON.stringify(header)} is not an HTTP field-name token`;
	const type = node.type;
	if (type !== "string" && type !== "integer" && type !== "boolean") {
		return `x-mcp-header ${header} is on type ${typeof type === "string" ? type : "unknown"}, not string, integer, or boolean`;
	}
	const key = header.toLowerCase();
	const previous = seen.get(key);
	if (previous !== undefined) return `x-mcp-header ${header} duplicates ${previous}`;
	seen.set(key, header);
	annotated.add(node);
	declarations.push({ path, header, type });
	return undefined;
}

function findStrayAnnotation(node: unknown, annotated: Set<object>, visited: Set<object>): string | undefined {
	if (typeof node !== "object" || node === null) return undefined;
	if (visited.has(node)) return undefined;
	visited.add(node);
	if (!Array.isArray(node) && "x-mcp-header" in node && !annotated.has(node)) {
		return "x-mcp-header is not on a statically reachable property";
	}
	if (Array.isArray(node)) {
		for (const item of node) {
			const reason = findStrayAnnotation(item, annotated, visited);
			if (reason) return reason;
		}
		return undefined;
	}
	for (const key of FORBIDDEN_KEYS) {
		if (key in node) {
			const reason = findStrayAnnotation((node as Record<string, unknown>)[key], annotated, visited);
			if (reason) return reason;
		}
	}
	const properties = (node as Record<string, unknown>).properties;
	if (isRecord(properties)) {
		for (const child of Object.values(properties)) {
			const reason = findStrayAnnotation(child, annotated, visited);
			if (reason) return reason;
		}
	}
	return undefined;
}

function valueAt(args: unknown, path: readonly string[]): unknown {
	let current = args;
	for (const key of path) {
		if (!isRecord(current) || !Object.hasOwn(current, key)) return undefined;
		current = current[key];
	}
	return current;
}

function encodeParam(declaration: HeaderDeclaration, value: unknown): string | undefined {
	if (declaration.type === "string") return typeof value === "string" ? encodeMcpHeaderValue(value) : undefined;
	if (declaration.type === "boolean") return typeof value === "boolean" ? (value ? "true" : "false") : undefined;
	if (declaration.type === "integer") {
		return typeof value === "number" && Number.isSafeInteger(value) ? String(value) : undefined;
	}
	return undefined;
}

/** Wrap fetch so Streamable HTTP posts pick up routing headers from the JSON-RPC body. */
export function fetchWithEventRouting(base: McpFetch = globalThis.fetch): McpFetch {
	return (input, init) => {
		const headers = new Headers(init?.headers);
		if (typeof init?.body === "string") {
			try {
				applyRoutingHeaders(headers, JSON.parse(init.body), headerContext.getStore());
			} catch {
				// A body that is not JSON keeps the headers the transport already set.
			}
		}
		return base(input, { ...init, headers });
	};
}
