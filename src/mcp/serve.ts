import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { randomUUID } from "node:crypto";
import type { ToolDef } from "./define-tool";
import {
	authenticate,
	handleOAuthRoute,
	type Principal,
	profiles,
	wwwAuthenticate,
} from "./oauth";

// ── Types ──────────────────────────────────────────────────────────────────────

export type TransportConfig =
	| { kind: "stdio" }
	| { kind: "http"; port: number; path?: string };

export type ServeConfig = {
	name: string;
	version: string;
	/** A function gets the principal of each session, so tools can act for that agent. */
	tools: Array<ToolDef<any>> | ((principal: Principal) => Array<ToolDef<any>>);
	/** When false, tools with `mutation: true` are not registered. */
	allowWrites: boolean;
	transport?: TransportConfig;
	/** Shown to the model on connect. */
	instructions?: string;
	/** Called once per new MCP session. */
	onSession?: (principal: string) => void;
};

const MASTER: Principal = { kind: "master" };
const toolsFor = (cfg: ServeConfig, principal: Principal = MASTER) =>
	typeof cfg.tools === "function" ? cfg.tools(principal) : cfg.tools;
const nameOf = (p: Principal) => (p.kind === "profile" ? p.label : "master");

// ── Env helpers ────────────────────────────────────────────────────────────────

/**
 * Resolve transport from env.
 *   MCP_TRANSPORT=http  +  MCP_PORT=3000  →  Streamable HTTP
 *   anything else                          →  stdio (default, works everywhere)
 */
export function transportFromEnv(): TransportConfig {
	const kind = process.env.MCP_TRANSPORT?.toLowerCase();
	if (kind === "http" || kind === "streamable-http") {
		const port = Number(process.env.MCP_PORT ?? 3000);
		const path = process.env.MCP_PATH ?? "/mcp";
		return { kind: "http", port, path };
	}
	return { kind: "stdio" };
}

/**
 * Unlock mutation tools when any of the listed env vars is truthy.
 * Default is locked — safe for public deployments.
 */
export function allowWritesFromEnv(...vars: string[]): boolean {
	for (const v of vars) {
		const raw = process.env[v];
		if (!raw) continue;
		const norm = raw.trim().toLowerCase();
		if (norm === "1" || norm === "true" || norm === "yes" || norm === "on")
			return true;
	}
	return false;
}

// ── Auth ───────────────────────────────────────────────────────────────────────
// Token checks and the OAuth front door live in ./oauth.

function extractBearer(req: IncomingMessage): string | null {
	const auth = req.headers["authorization"];
	if (!auth || !auth.startsWith("Bearer ")) return null;
	return auth.slice(7).trim();
}

// ── HTTP helpers ───────────────────────────────────────────────────────────────

const CORS_HEADERS = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Headers": "Authorization, Content-Type, mcp-session-id",
	"Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
	"Access-Control-Expose-Headers": "WWW-Authenticate",
};

function sendJson(
	res: ServerResponse,
	status: number,
	body: unknown,
	headers: Record<string, string> = {},
) {
	const data = JSON.stringify(body, null, 2);
	res.writeHead(status, {
		"Content-Type": "application/json",
		"Cache-Control": "no-store",
		...CORS_HEADERS,
		...headers,
	});
	res.end(data);
}

function sendText(res: ServerResponse, status: number, body: string) {
	res.writeHead(status, {
		"Content-Type": "text/plain; charset=utf-8",
		...CORS_HEADERS,
	});
	res.end(body);
}

function resolveIssuer(req: IncomingMessage): string {
	const env = process.env.MCP_ISSUER;
	if (env) return env.replace(/\/$/, "");
	const proto =
		(req.headers["x-forwarded-proto"] as string | undefined) ?? "http";
	const host =
		(req.headers["x-forwarded-host"] as string | undefined) ??
		req.headers.host ??
		"localhost";
	return `${proto}://${host}`;
}

// ── Tool registration ─────────────────────────────────────────────────────────

function registerTools(
	server: McpServer,
	tools: Array<ToolDef<any>>,
	allowWrites: boolean,
) {
	let registered = 0;
	let skipped = 0;
	for (const tool of tools) {
		if (tool.mutation && !allowWrites) {
			skipped++;
			continue;
		}
		const annotations: Record<string, boolean> = { openWorldHint: true };
		if (!tool.mutation) annotations.readOnlyHint = true;
		if (tool.destructive) annotations.destructiveHint = true;
		if (tool.idempotent) annotations.idempotentHint = true;
		const config: Record<string, unknown> = {
			description: tool.description,
			annotations,
		};
		if (tool.schema) config.inputSchema = tool.schema;
		server.registerTool(tool.name, config as any, tool.handler as any);
		registered++;
	}
	return { registered, skipped };
}

// ── HTTP server ────────────────────────────────────────────────────────────────

function createMcpServer(cfg: ServeConfig, who: Principal): McpServer {
	const principal = nameOf(who);
	const srv = new McpServer(
		{ name: cfg.name, version: cfg.version },
		{ capabilities: {}, instructions: cfg.instructions },
	);
	cfg.onSession?.(principal);
	const { registered, skipped } = registerTools(
		srv,
		toolsFor(cfg, who),
		cfg.allowWrites,
	);
	process.stderr.write(
		`[mcp] session principal=${principal} — tools=${registered} hidden=${skipped} writes=${cfg.allowWrites ? "on" : "off"}\n`,
	);
	return srv;
}

async function startHttp(port: number, mcpPath: string, cfg: ServeConfig) {
	const sessions = new Map<
		string,
		{ transport: StreamableHTTPServerTransport; owner: string }
	>();
	const startedAt = Date.now();
	const serverName = process.env.MCP_SERVER_NAME ?? cfg.name;

	const httpServer = createServer(
		async (req: IncomingMessage, res: ServerResponse) => {
			try {
				await handleRequest(req, res, {
					sessions,
					startedAt,
					mcpPath,
					cfg,
					serverName,
				});
			} catch (err) {
				process.stderr.write(`[mcp] unhandled: ${err}\n`);
				if (!res.headersSent)
					sendJson(res, 500, { error: "internal_server_error" });
			}
		},
	);

	await new Promise<void>((resolve) => httpServer.listen(port, "127.0.0.1", resolve));

	const issuer = process.env.MCP_ISSUER ?? `http://localhost:${port}`;
	const hasKey = !!process.env.MCP_API_KEY;
	process.stderr.write(
		`[mcp] ${cfg.name}@${cfg.version}  http :${port}${mcpPath}  writes=${cfg.allowWrites ? "on" : "off"}  auth=${hasKey ? "bearer+oauth" : "closed: no key"}\n`,
	);
	process.stderr.write(
		`[mcp] issuer=${issuer}  health=${issuer}/health  tools=${issuer}/tools\n`,
	);
	process.stderr.write(`[mcp] oauth access profiles=${profiles.size()}\n`);
	if (!hasKey) {
		process.stderr.write(
			`[mcp] ⚠️  MCP_API_KEY not set — endpoint is publicly accessible\n`,
		);
	}
}

type HandlerCtx = {
	sessions: Map<string, { transport: StreamableHTTPServerTransport; owner: string }>;
	startedAt: number;
	mcpPath: string;
	cfg: ServeConfig;
	serverName: string;
};

async function handleRequest(
	req: IncomingMessage,
	res: ServerResponse,
	ctx: HandlerCtx,
) {
	const { sessions, startedAt, mcpPath, cfg, serverName } = ctx;
	const url = new URL(
		req.url ?? "/",
		`http://${req.headers.host ?? "localhost"}`,
	);
	const { pathname } = url;
	const method = req.method ?? "GET";

	// ── CORS preflight ────────────────────────────────────────────────────────
	if (method === "OPTIONS") {
		res.writeHead(204, { ...CORS_HEADERS, "Access-Control-Max-Age": "86400" });
		res.end();
		return;
	}

	// ── Health check ──────────────────────────────────────────────────────────
	if (pathname === "/health" && method === "GET") {
		const visible = toolsFor(cfg).filter((t) => !t.mutation || cfg.allowWrites);
		sendJson(res, 200, {
			status: "ok",
			name: cfg.name,
			version: cfg.version,
			uptime_s: Math.floor((Date.now() - startedAt) / 1000),
			tools: visible.length,
			writes: cfg.allowWrites,
			transport: "streamable-http",
		});
		return;
	}

	// ── Tool catalog (JSON) ───────────────────────────────────────────────────
	if (pathname === "/tools" && method === "GET") {
		const visible = toolsFor(cfg).filter((t) => !t.mutation || cfg.allowWrites);
		sendJson(res, 200, {
			server: cfg.name,
			version: cfg.version,
			mcp_endpoint: `${resolveIssuer(req)}${mcpPath}`,
			tools: visible.map((t) => ({
				name: t.name,
				description: t.description,
				mutation: t.mutation ?? false,
				destructive: t.destructive ?? false,
				idempotent: t.idempotent ?? false,
			})),
		});
		return;
	}

	// ── LLMs.txt (machine-readable discovery) ────────────────────────────────
	if (pathname === "/llms.txt" && method === "GET") {
		const issuer = resolveIssuer(req);
		const visible = toolsFor(cfg).filter((t) => !t.mutation || cfg.allowWrites);
		const toolDocs = visible
			.map((t) => `### ${t.name}\n\n${t.description}`)
			.join("\n\n---\n\n");
		sendText(
			res,
			200,
			[
				`# ${serverName}`,
				``,
				`> ${cfg.name} — MCP server v${cfg.version}`,
				``,
				`Connect at: ${issuer}${mcpPath}`,
				`Health:     ${issuer}/health`,
				`Tools JSON: ${issuer}/tools`,
				``,
				`## Tools (${visible.length})`,
				``,
				toolDocs,
			].join("\n"),
		);
		return;
	}

	// ── OAuth (metadata, registration, authorize, token) ─────────────────────
	if (
		await handleOAuthRoute({
			req,
			res,
			url,
			method,
			issuer: resolveIssuer(req),
			serverName,
			mcpPath,
			allowWrites: cfg.allowWrites,
			sendJson,
		})
	)
		return;

	// ── MCP endpoint ──────────────────────────────────────────────────────────
	if (pathname === mcpPath || pathname === mcpPath + "/") {
		const bearer = extractBearer(req);
		const principal = authenticate(bearer);
		if (!principal) {
			const challenge = wwwAuthenticate(
				resolveIssuer(req),
				mcpPath,
				bearer !== null,
			);
			sendJson(res, 401, {
				error: "unauthorized",
				error_description: "Valid Bearer token required",
				hint: 'Set MCP_API_KEY on the server and pass it as "Authorization: Bearer <key>"',
			}, { "WWW-Authenticate": challenge });
			return;
		}

		const sessionId =
			(req.headers["mcp-session-id"] as string | undefined) ?? undefined;
		let sessionData = sessionId ? sessions.get(sessionId) : undefined;
		if (sessionData && sessionData.owner !== nameOf(principal)) {
			sendJson(res, 403, { error: "forbidden", error_description: "this session belongs to another agent" });
			return;
		}

		if (!sessionData) {
			// Each HTTP session gets its own McpServer instance
			// (McpServer/Protocol only supports one transport connection)
			const mcpServer = createMcpServer(cfg, principal);
			const transport = new StreamableHTTPServerTransport({
				sessionIdGenerator: () => randomUUID(),
				onsessioninitialized: (id: string) => {
					sessions.set(id, { transport, owner: nameOf(principal) });
				},
			});
			transport.onclose = () => {
				if (transport.sessionId) sessions.delete(transport.sessionId);
			};
			await mcpServer.connect(transport);
			sessionData = { transport, owner: nameOf(principal) };
		}

		await sessionData.transport.handleRequest(req, res);
		return;
	}

	// ── 404 ───────────────────────────────────────────────────────────────────
	sendJson(res, 404, { error: "not_found", path: pathname });
}

// ── Stdio ──────────────────────────────────────────────────────────────────────

async function startStdio(server: McpServer) {
	const transport = new StdioServerTransport();
	await server.connect(transport);
}

// ── Public API ─────────────────────────────────────────────────────────────────

export async function serveMcp(cfg: ServeConfig): Promise<void> {
	process.stderr.write(
		`[mcp] ${cfg.name}@${cfg.version} — sessions created on demand\n`,
	);

	const transport = cfg.transport ?? transportFromEnv();
	if (transport.kind === "http") {
		await startHttp(transport.port, transport.path ?? "/mcp", cfg);
	} else {
		// stdio: single server instance
		const server = new McpServer(
			{ name: cfg.name, version: cfg.version },
			{ capabilities: {} },
		);
		const { registered, skipped } = registerTools(
			server,
			toolsFor(cfg),
			cfg.allowWrites,
		);
		process.stderr.write(
			`[mcp] ${cfg.name}@${cfg.version} — tools=${registered} hidden=${skipped} writes=${cfg.allowWrites ? "on" : "off"}\n`,
		);
		await startStdio(server);
	}
}
