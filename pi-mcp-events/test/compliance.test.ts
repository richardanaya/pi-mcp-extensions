import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { McpError, StreamableHttpTransport, type JsonRpcMessage, type JsonRpcRequest } from "@earendil-works/pi-mcp";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import { acceptEventType } from "../src/events.ts";
import { buildParamHeaders, fetchWithEventRouting, scanHeaderAnnotations } from "../src/headers.ts";
import { callEvent, dedupeOccurrences, POLL_FLOOR_MS, pollWaitMs } from "../src/session.ts";
import { NO_EXPIRY_REFRESH_MS, refreshDelay } from "../src/subscriptions.ts";
import {
	callbackResponse,
	createWebhookInbox,
	EVENTS_ERROR_CODES,
	formatEventsError,
	generateWebhookSecret,
	isWebhookSecret,
	normalizeOwnRequestId,
	signWebhook,
	EventSession,
} from "../src/wire.ts";

const SECRET = `whsec_${Buffer.from("0123456789abcdef01234567").toString("base64")}`;

function isRequest(message: JsonRpcMessage): message is JsonRpcRequest {
	return "id" in message && "method" in message;
}

describe("x-mcp-header annotations", () => {
	it("keeps string, integer, and boolean properties and rejects the rest", () => {
		const ok = scanHeaderAnnotations({
			type: "object",
			properties: {
				region: { type: "string", "x-mcp-header": "Region" },
				count: { type: "integer", "x-mcp-header": "Count" },
				urgent: { type: "boolean", "x-mcp-header": "Urgent" },
				nested: { type: "object", properties: { zone: { type: "string", "x-mcp-header": "Zone" } } },
			},
		});
		assert.equal(ok.ok, true);
		if (!ok.ok) return;
		assert.deepEqual(
			ok.declarations.map((item) => item.header),
			["Region", "Count", "Urgent", "Zone"],
		);
		assert.equal(scanHeaderAnnotations({ type: "object", properties: { n: { type: "number", "x-mcp-header": "N" } } }).ok, false);
		assert.equal(scanHeaderAnnotations({ type: "object", properties: { tags: { type: "array", items: { type: "string", "x-mcp-header": "Tag" } } } }).ok, false);
		assert.equal(scanHeaderAnnotations({ type: "object", properties: { a: { type: "string", "x-mcp-header": "Dup" }, b: { type: "string", "x-mcp-header": "dup" } } }).ok, false);
		assert.equal(scanHeaderAnnotations({ type: "object", "x-mcp-header": "Root" }).ok, false);
	});

	it("excludes an invalid event type on HTTP and keeps it on stdio", () => {
		const event = { name: "ticks", delivery: ["poll"], inputSchema: { type: "object", properties: { n: { type: "number", "x-mcp-header": "N" } } } };
		const warnings: string[] = [];
		const original = console.warn;
		console.warn = (message?: unknown) => {
			warnings.push(String(message));
		};
		try {
			assert.equal(acceptEventType(event, true), undefined);
		} finally {
			console.warn = original;
		}
		assert.match(warnings[0] ?? "", /excluding event type 'ticks'/);
		assert.equal(acceptEventType(event, false)?.name, "ticks");
		const kept = acceptEventType(
			{ name: "mail", delivery: ["poll"], inputSchema: { type: "object", properties: { region: { type: "string", "x-mcp-header": "Region" } } } },
			true,
		);
		assert.deepEqual(kept?.headerDeclarations, [{ path: ["region"], header: "Region", type: "string" }]);
	});

	it("encodes argument values and omits null", () => {
		const headers = buildParamHeaders(
			[
				{ path: ["region"], header: "Region", type: "string" },
				{ path: ["urgent"], header: "Urgent", type: "boolean" },
				{ path: ["count"], header: "Count", type: "integer" },
				{ path: ["note"], header: "Note", type: "string" },
			],
			{ region: "Hello, 世界", urgent: false, count: 3, note: null },
		);
		assert.equal(headers["Mcp-Param-Region"], "=?base64?SGVsbG8sIOS4lueVjA==?=");
		assert.equal(headers["Mcp-Param-Urgent"], "false");
		assert.equal(headers["Mcp-Param-Count"], "3");
		assert.equal(headers["Mcp-Param-Note"], undefined);
	});
});

describe("routing headers on the wire", () => {
	it("mirrors annotated arguments into Mcp-Param and drops a stale one", async () => {
		const seen: Record<string, string | null>[] = [];
		const fetchImpl: typeof fetch = async (_input, init) => {
			const headers = new Headers(init?.headers);
			const body = JSON.parse(String(init?.body)) as { id?: number; method?: string };
			if (body.method === "events/poll") {
				seen.push({
					region: headers.get("Mcp-Param-Region"),
					stale: headers.get("Mcp-Param-Stale"),
					name: headers.get("Mcp-Name"),
				});
			}
			const result =
				body.method === "server/discover"
					? { supportedVersions: ["2026-07-28"], capabilities: { extensions: { "io.modelcontextprotocol/events": {} } } }
					: { events: [], cursor: null, truncated: false, hasMore: false };
			return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200, headers: { "content-type": "application/json" } });
		};
		const transport = new StreamableHttpTransport({
			url: "https://events.example/mcp",
			fetch: fetchWithEventRouting(fetchImpl),
			headers: { "Mcp-Param-Stale": "old" },
			openGetStream: false,
		});
		const session = await EventSession.open(transport);
		await session.request(
			"events/poll",
			{ name: "comment.created", arguments: { region: "us-west1" }, cursor: null },
			{ declarations: [{ path: ["region"], header: "Region", type: "string" }] },
		);
		await session.close();
		assert.deepEqual(seen[0], { region: "us-west1", stale: null, name: "comment.created" });
	});

	it("lists again and retries once after HeaderMismatch", async () => {
		const { client: clientTransport, server } = createInMemoryTransportPair();
		await server.start();
		let polls = 0;
		server.onMessage((message) => {
			if (!isRequest(message)) return;
			if (message.method === "server/discover") {
				void server.send({
					jsonrpc: "2.0",
					id: message.id,
					result: { supportedVersions: ["2026-07-28"], capabilities: { extensions: { "io.modelcontextprotocol/events": {} } } },
				});
				return;
			}
			if (message.method === "events/list") {
				void server.send({
					jsonrpc: "2.0",
					id: message.id,
					result: { events: [{ name: "comment.created", delivery: ["poll"], inputSchema: { type: "object", properties: { region: { type: "string", "x-mcp-header": "Region" } } } }] },
				});
				return;
			}
			if (message.method === "events/poll") {
				polls += 1;
				if (polls === 1) {
					void server.send({ jsonrpc: "2.0", id: message.id, error: { code: EVENTS_ERROR_CODES.headerMismatch, message: "HeaderMismatch" } });
					return;
				}
				void server.send({ jsonrpc: "2.0", id: message.id, result: { events: [], cursor: "c", truncated: false, hasMore: false } });
			}
		});
		const session = await EventSession.open(clientTransport);
		const result = await callEvent(session, true, "events/poll", { name: "comment.created", arguments: { region: "us" }, cursor: null }, { declarations: [] }, "comment.created");
		assert.equal(polls, 2);
		assert.equal((result as { cursor: string }).cursor, "c");
		await session.close();
	});
});

describe("poll floor and dedup", () => {
	it("waits at least the floor unless the server still has more", () => {
		assert.equal(POLL_FLOOR_MS, 1000);
		assert.equal(pollWaitMs(true, 30_000), 0);
		assert.equal(pollWaitMs(false, 50), 1000);
		assert.equal(pollWaitMs(false, 30_000), 30_000);
		assert.equal(pollWaitMs(false, undefined), 1000);
	});

	it("drops a repeated eventId inside one result", () => {
		const event = { eventId: "evt_1", name: "ticks", timestamp: "2026-11-20T00:00:00Z", data: {} };
		assert.equal(dedupeOccurrences([event, { ...event }, { ...event, eventId: "evt_2" }]).length, 2);
	});
});

describe("subscription refresh", () => {
	it("refreshes one minute before refreshBefore and once a day when there is no expiry", () => {
		const now = Date.parse("2026-11-20T00:00:00Z");
		assert.equal(refreshDelay("2026-11-20T01:00:00Z", now), 59 * 60 * 1000);
		assert.equal(refreshDelay("2026-11-20T00:00:30Z", now), 1000);
		assert.equal(refreshDelay(null, now), NO_EXPIRY_REFRESH_MS);
		assert.equal(NO_EXPIRY_REFRESH_MS, 24 * 60 * 60 * 1000);
	});
});

describe("webhook receiver helper", () => {
	it("dedupes webhook-id, dedupes eventId per subscription, and classifies gap and terminated", () => {
		const inbox = createWebhookInbox();
		const now = 1739980800 * 1000;
		const event = JSON.stringify({ eventId: "evt_1", name: "ticks", timestamp: "2026-11-20T00:00:00Z", data: {}, cursor: "c1" });
		const headers = (id: string) => ({ id, timestamp: "1739980800", signature: signWebhook(SECRET, id, "1739980800", event), subscriptionId: "sub_1" });
		const first = callbackResponse(SECRET, headers("msg_1"), event, now, inbox);
		assert.equal(first.forward?.type, "event");
		const retry = callbackResponse(SECRET, headers("msg_1"), event, now, inbox);
		assert.equal(retry.duplicate, true);
		const again = callbackResponse(SECRET, headers("msg_2"), event, now, inbox);
		assert.equal(again.duplicate, true);
		const other = JSON.stringify({ eventId: "evt_1", name: "ticks", timestamp: "2026-11-20T00:00:00Z", data: {}, cursor: "c1" });
		const otherHeaders = { id: "msg_3", timestamp: "1739980800", signature: signWebhook(SECRET, "msg_3", "1739980800", other), subscriptionId: "sub_2" };
		const secondSub = callbackResponse(SECRET, otherHeaders, other, now, inbox);
		assert.equal(secondSub.duplicate, undefined);
		const gap = JSON.stringify({ type: "gap", cursor: "fresh" });
		const gapHeaders = { id: "msg_gap_1", timestamp: "1739980800", signature: signWebhook(SECRET, "msg_gap_1", "1739980800", gap), subscriptionId: "sub_1" };
		assert.deepEqual(callbackResponse(SECRET, gapHeaders, gap, now, inbox).forward, { type: "gap", cursor: "fresh" });
		const ended = JSON.stringify({ type: "terminated", error: { code: -32024, message: "Forbidden" } });
		const endedHeaders = { id: "msg_terminated_1", timestamp: "1739980800", signature: signWebhook(SECRET, "msg_terminated_1", "1739980800", ended) };
		assert.equal(callbackResponse(SECRET, endedHeaders, ended, now, inbox).forward?.type, "terminated");
		assert.equal(callbackResponse(SECRET, { timestamp: "1739980800", signature: "v1,x" }, event, now).status, 400);
	});

	it("generates a secret the subscribe check accepts", () => {
		assert.equal(isWebhookSecret(generateWebhookSecret()), true);
	});
});

describe("errors and request ids", () => {
	it("names the events error codes and keeps data", () => {
		const text = formatEventsError(new McpError(EVENTS_ERROR_CODES.headerMismatch, "header mismatch", { header: "Region" }));
		assert.match(text, /HeaderMismatch \(-32020\)/);
		assert.match(text, /"header":"Region"/);
	});

	it("matches a numeric request id that the server echoed as a string", async () => {
		assert.equal(normalizeOwnRequestId("12"), 12);
		assert.equal(normalizeOwnRequestId("01"), "01");
		const { client: clientTransport, server } = createInMemoryTransportPair();
		await server.start();
		server.onMessage((message) => {
			if (!isRequest(message)) return;
			const id = String(message.id);
			const result = message.method === "server/discover" ? { supportedVersions: ["2026-07-28"], capabilities: { extensions: {} } } : { ok: true };
			void server.send({ jsonrpc: "2.0", id, result });
		});
		const session = await EventSession.open(clientTransport);
		const result = await session.request("events/list", {});
		assert.deepEqual(result, { ok: true });
		await session.close();
	});
});
