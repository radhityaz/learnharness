import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";

import type { ImageContent, JsonObject, TextContent, Tool } from "@earendil-works/pi-ai";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
	CallToolRequestSchema,
	ListToolsRequestSchema,
	type CallToolResult,
	type Tool as McpTool,
} from "@modelcontextprotocol/sdk/types.js";

import type { AcpPermissionRequest } from "./acp-client.ts";
import { MCP_SERVER_NAME } from "./sessions.ts";

/**
 * LearnHarness's tools for one Antigravity chat, served to agy over a
 * loopback MCP endpoint (design B, docs/antigravity.md).
 *
 * Unlike the Claude Code bridge, nothing is queued for a pi loop: agy is
 * the agent loop, so a `tools/call` runs the LearnHarness tool right away
 * through the handler the running turn binds (`bind`).
 *
 * agy lists the tools once, when its process starts. The tool set's
 * `signature` therefore belongs in the process key (sessions.ts): a new
 * phase or a toggled tool restarts agy, which resumes its session with
 * `session/load` and lists the new set.
 *
 * Stateless MCP transport: every POST gets a fresh server, so agy's
 * re-initialize after a restart needs no session bookkeeping. agy opens a
 * GET (SSE) stream without its Authorization header; GET and DELETE are
 * answered 405 before the token check, and every POST requires the token.
 */

const LOOPBACK_HOST = "127.0.0.1";
const TOKEN_BYTES = 32;

export type AgyToolCall = { name: string; arguments: JsonObject };

export type AgyToolOutcome = { content: (TextContent | ImageContent)[]; isError: boolean };

export type AgyToolCallHandler = (call: AgyToolCall, signal: AbortSignal) => Promise<AgyToolOutcome>;

export type AgyToolHost = {
	readonly url: string;
	readonly token: string;
	/** Changes whenever the served tool set changes (name, description or schema). */
	readonly signature: string;
	setTools(tools: readonly Tool[]): void;
	/** The running turn's executor; null between turns. */
	bind(handler: AgyToolCallHandler | null): void;
	toolNames(): string[];
	close(): Promise<void>;
};

export const NO_TURN_TEXT = "No LearnHarness turn is running. End your turn.";
export const UNKNOWN_TOOL_TEXT = "This tool is not available right now.";

function toMcpTool(tool: Tool): McpTool {
	// JSON round trip: TypeBox schemas carry symbol keys that are not part of the wire schema.
	return { name: tool.name, description: tool.description, inputSchema: JSON.parse(JSON.stringify(tool.parameters)) as McpTool["inputSchema"] };
}

/** A stable fingerprint of a tool set as agy sees it. Pure. */
export function toolSignature(tools: readonly Tool[]): string {
	const wire = [...tools].map(toMcpTool).sort((a, b) => a.name.localeCompare(b.name));
	return createHash("sha256").update(JSON.stringify(wire)).digest("hex").slice(0, 16);
}

/** "MCP Tool quiz" → "quiz"; agy's permission title for an MCP tool call. Pure. */
export function mcpToolNameFromTitle(title: unknown): string | null {
	if (typeof title !== "string") return null;
	const match = /^MCP Tool (\S+)$/.exec(title.trim());
	return match ? match[1]! : null;
}

/**
 * The permission rule (owner decision 4, 2026-12-03): allow only this
 * host's own tools; every built-in agy tool (files, terminal, browser,
 * search) is rejected. Pure.
 */
export function decidePermission(request: AcpPermissionRequest, toolNames: readonly string[]): "allow" | "reject" {
	const name = mcpToolNameFromTitle(request.toolCall.title);
	return name !== null && toolNames.includes(name) ? "allow" : "reject";
}

function toMcpContent(block: TextContent | ImageContent): CallToolResult["content"][number] {
	return block.type === "text" ? { type: "text", text: block.text } : { type: "image", data: block.data, mimeType: block.mimeType };
}

function errorResult(text: string): CallToolResult {
	return { content: [{ type: "text", text }], isError: true };
}

function isAuthorized(header: string | undefined, expected: Buffer): boolean {
	if (header === undefined) return false;
	const actual = Buffer.from(header);
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export async function createAgyToolHost(): Promise<AgyToolHost> {
	const token = randomBytes(TOKEN_BYTES).toString("hex");
	const expected = Buffer.from(`Bearer ${token}`);
	let tools: readonly Tool[] = [];
	let signature = toolSignature(tools);
	let handler: AgyToolCallHandler | null = null;

	const createServer = () => {
		const server = new Server({ name: MCP_SERVER_NAME, version: "1.0.0" }, { capabilities: { tools: {} } });
		server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: tools.map(toMcpTool) }));
		server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
			const name = request.params.name;
			if (!tools.some((tool) => tool.name === name)) return errorResult(UNKNOWN_TOOL_TEXT);
			const current = handler;
			if (!current) return errorResult(NO_TURN_TEXT);
			try {
				const outcome = await current({ name, arguments: (request.params.arguments ?? {}) as JsonObject }, extra.signal);
				return { content: outcome.content.map(toMcpContent), isError: outcome.isError };
			} catch (error) {
				console.error("[antigravity] tool call failed", error);
				return errorResult("The tool failed.");
			}
		});
		return server;
	};

	const httpServer = http.createServer((req, res) => {
		if (req.method !== "POST") {
			res.writeHead(405, { Allow: "POST" }).end();
			return;
		}
		if (!isAuthorized(req.headers.authorization, expected)) {
			res.writeHead(401).end();
			return;
		}
		const server = createServer();
		const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
		res.on("close", () => {
			void transport.close();
			void server.close();
		});
		server
			.connect(transport)
			.then(() => transport.handleRequest(req, res))
			.catch((error: unknown) => {
				console.error("[antigravity] MCP request failed", error);
				if (!res.headersSent) res.writeHead(500);
				res.end();
			});
	});

	const address = await new Promise<AddressInfo>((resolve, reject) => {
		httpServer.once("error", reject);
		httpServer.listen(0, LOOPBACK_HOST, () => resolve(httpServer.address() as AddressInfo));
	});

	return {
		url: `http://${LOOPBACK_HOST}:${address.port}/mcp`,
		token,
		get signature() {
			return signature;
		},
		setTools(next) {
			tools = [...next];
			signature = toolSignature(tools);
		},
		bind(next) {
			handler = next;
		},
		toolNames: () => tools.map((tool) => tool.name),
		close: () =>
			new Promise<void>((resolve, reject) => {
				handler = null;
				httpServer.closeAllConnections();
				httpServer.close((error) => (error ? reject(error) : resolve()));
			}),
	};
}
