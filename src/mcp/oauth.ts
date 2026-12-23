/**
 * OAuth 2.0 front door for the MCP endpoint.
 *
 * Why this exists: the first version handed the real MCP_API_KEY to anyone who
 * walked the authorize/token endpoints (no login, any redirect_uri), and it
 * supported none of the ways Claude obtains a client_id, so the default
 * "Add custom connector" flow could not even start.
 *
 * Design
 *  - client_id is a label only. All three ways of getting one work: a Client ID
 *    Metadata Document URL, Dynamic Client Registration (POST /register), or a
 *    typed-in id such as `wazzan`.
 *  - Security rests on two checks that do not depend on client_id:
 *      1. redirect_uri must be on a fixed allow-list (Claude's callbacks, plus
 *         loopback for CLIs), so a grant can only be delivered to Claude.
 *      2. the person must type an access code before a grant is issued.
 *  - Access codes: one per person in a JSON file (sha256 hashes only). Removing
 *    or rotating a code kills every token that person holds; others are
 *    unaffected.
 *  - Tokens are HMAC-signed and bound to a profile. The token endpoint never
 *    returns MCP_API_KEY. MCP_API_KEY itself still works as a Bearer for
 *    existing clients. Rotating MCP_API_KEY invalidates every OAuth token
 *    (it derives the signing key).
 */
import {
	createHash,
	createHmac,
	randomBytes,
	timingSafeEqual,
} from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";

// ── Tunables ───────────────────────────────────────────────────────────────────

const ACCESS_TOKEN_TTL_S = 90 * 24 * 3600; // the expires_in clients were already told
const REFRESH_TOKEN_TTL_S = 365 * 24 * 3600;
const PENDING_CODE_TTL_MS = 5 * 60 * 1000;
const MAX_BODY_BYTES = 64 * 1024;
const FAILS_PER_IP = 6;
const FAILS_GLOBAL = 40;
const FAIL_WINDOW_MS = 10 * 60 * 1000;

// ── Small helpers ──────────────────────────────────────────────────────────────

function log(msg: string): void {
	process.stderr.write(`[oauth] ${msg}\n`);
}

/** Printable-ASCII, length-capped copy of untrusted text for log lines. */
function clean(s: string, max = 80): string {
	return s.replace(/[^\x20-\x7e]/g, "?").slice(0, max);
}

/** Constant-time string compare; lengths are compared in bytes, after padding. */
export function safeCompare(a: string, b: string): boolean {
	const ab = Buffer.from(a);
	const bb = Buffer.from(b);
	const len = Math.max(ab.length, bb.length, 32);
	const pa = Buffer.alloc(len);
	const pb = Buffer.alloc(len);
	ab.copy(pa);
	bb.copy(pb);
	const same = timingSafeEqual(pa, pb);
	return same && ab.length === bb.length;
}

function header(req: IncomingMessage, name: string): string | undefined {
	const v = req.headers[name];
	return Array.isArray(v) ? v[0] : v;
}

/** Real client address behind Cloudflare / the reverse proxy. */
export function clientIp(req: IncomingMessage): string {
	const cf = header(req, "cf-connecting-ip");
	if (cf) return cf.trim();
	const xff = header(req, "x-forwarded-for");
	if (xff) return xff.split(",")[0]!.trim();
	return req.socket.remoteAddress ?? "unknown";
}

function escHtml(s: string): string {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

class BodyTooLarge extends Error {}

function readLimited(req: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		let tooBig = false;
		req.on("data", (c: Buffer) => {
			size += c.length;
			if (size > MAX_BODY_BYTES) {
				if (!tooBig) {
					tooBig = true;
					reject(new BodyTooLarge());
				}
				return; // keep draining, stop buffering
			}
			chunks.push(c);
		});
		req.on("end", () => {
			if (!tooBig) resolve(Buffer.concat(chunks).toString());
		});
		req.on("error", reject);
	});
}

function parseForm(body: string): Record<string, string> {
	return Object.fromEntries(new URLSearchParams(body));
}

// ── Redirect allow-list ────────────────────────────────────────────────────────

const CLAUDE_CALLBACKS = new Set([
	"https://claude.ai/api/mcp/auth_callback",
	"https://claude.com/api/mcp/auth_callback",
]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function extraRedirects(): Set<string> {
	return new Set(
		(process.env.MCP_EXTRA_REDIRECTS ?? "")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
	);
}

/**
 * The only places an authorization code may be delivered. A code that reaches
 * anyone else would be a working credential, so this is checked on every
 * authorize request, GET and POST, and on registration.
 */
export function isAllowedRedirect(raw: string | null | undefined): boolean {
	if (!raw || raw.length > 2048) return false;
	let u: URL;
	try {
		u = new URL(raw);
	} catch {
		return false;
	}
	if (u.username || u.password || u.hash) return false;
	if (u.protocol === "https:" && !u.search) {
		if (CLAUDE_CALLBACKS.has(`${u.origin}${u.pathname}`)) return true;
		if (extraRedirects().has(raw)) return true;
	}
	// RFC 8252 §7.3: loopback redirect for native/CLI clients (random port).
	if (u.protocol === "http:" && LOOPBACK_HOSTS.has(u.hostname)) return true;
	return false;
}

// ── Access codes ───────────────────────────────────────────────────────────────

// Crockford base32: no I, L, O, U. 16 chars = 80 bits.
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function generateAccessCode(): string {
	const bytes = randomBytes(16);
	let out = "";
	for (let i = 0; i < 16; i++) out += CODE_ALPHABET[bytes[i]! & 31];
	return out.replace(/(.{4})(?=.)/g, "$1-");
}

/** Forgiving about case, spaces, dashes and look-alike letters (phone typing). */
export function normalizeCode(raw: string): string {
	return raw
		.toUpperCase()
		.replace(/[\s-]/g, "")
		.replace(/O/g, "0")
		.replace(/[IL]/g, "1");
}

export function hashCode(raw: string): string {
	return createHash("sha256").update(normalizeCode(raw)).digest("hex");
}

/** `projects` absent = every project. Present = only these. */
export type Profile = { label: string; hash: string; note?: string; projects?: string[] };

const LABEL_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const HASH_RE = /^[0-9a-f]{64}$/;

/** Short id of a code; tokens carry it so rotating the code revokes them. */
export function codeId(hash: string): string {
	return hash.slice(0, 12);
}

/**
 * Profiles live in a JSON file: {"profiles": {"<label>": {"hash": "<sha256>",
 * "note": "...", "projects": ["a", "b"]}}}. A projects list that is not an
 * array of non-empty strings makes the profile invalid. Re-read whenever the
 * file changes, so adding or revoking a person needs no restart. Missing or
 * unreadable file = no profiles = closed.
 */
export class ProfileStore {
	private stamp = "";
	private byLabel = new Map<string, Profile>();

	constructor(
		private readonly filePath: () => string = () =>
			process.env.MCP_ACCESS_FILE ?? "access-profiles.json",
	) {}

	private refresh(): void {
		const path = this.filePath();
		let stamp = "missing";
		try {
			const st = statSync(path);
			stamp = `${path}|${st.mtimeMs}|${st.size}`;
		} catch {
			/* no file: no profiles */
		}
		if (stamp === this.stamp) return;
		this.stamp = stamp;
		this.byLabel = new Map();
		if (stamp === "missing") return;
		try {
			const raw = JSON.parse(readFileSync(path, "utf8")) as {
				profiles?: Record<string, { hash?: unknown; note?: unknown; projects?: unknown }>;
			};
			for (const [label, v] of Object.entries(raw.profiles ?? {})) {
				if (!LABEL_RE.test(label)) continue;
				if (typeof v?.hash !== "string" || !HASH_RE.test(v.hash)) continue;
				const list = v.projects;
				if (list !== undefined && !(Array.isArray(list) && list.every((x) => typeof x === "string" && x.trim() !== ""))) continue;
				this.byLabel.set(label, {
					label,
					hash: v.hash,
					note: typeof v.note === "string" ? v.note : undefined,
					...(list === undefined ? {} : { projects: [...(list as string[])] }),
				});
			}
		} catch (e) {
			log(`access file unreadable (${(e as Error).message}); treating as empty`);
		}
	}

	size(): number {
		this.refresh();
		return this.byLabel.size;
	}

	get(label: string): Profile | undefined {
		this.refresh();
		return this.byLabel.get(label);
	}

	list(): Profile[] {
		this.refresh();
		return [...this.byLabel.values()];
	}

	/** Constant-time over every profile; never exits early on a match. */
	findByCode(code: string): Profile | undefined {
		this.refresh();
		const want = Buffer.from(hashCode(code), "hex");
		let hit: Profile | undefined;
		for (const p of this.byLabel.values()) {
			const same = timingSafeEqual(want, Buffer.from(p.hash, "hex"));
			if (same && !hit) hit = p;
		}
		return hit;
	}
}

export const profiles = new ProfileStore();

// ── Signed tokens ──────────────────────────────────────────────────────────────

type TokenKind = "a" | "r"; // access | refresh

function signingKey(apiKey: string): Buffer {
	return createHmac("sha256", apiKey).update("wazzan/oauth/v1").digest();
}

export function mintToken(
	apiKey: string,
	kind: TokenKind,
	profile: Profile,
	ttlSeconds: number,
	now = Date.now(),
): string {
	const payload = Buffer.from(
		JSON.stringify({
			k: kind,
			p: profile.label,
			c: codeId(profile.hash),
			e: Math.floor(now / 1000) + ttlSeconds,
			j: randomBytes(6).toString("hex"),
		}),
	).toString("base64url");
	const sig = createHmac("sha256", signingKey(apiKey))
		.update(`wzn1.${payload}`)
		.digest("base64url");
	return `wzn1.${payload}.${sig}`;
}

/** The profile a valid, unexpired, unrevoked token of this kind belongs to. */
export function verifyToken(
	apiKey: string,
	token: string,
	kind: TokenKind,
	store: ProfileStore = profiles,
	now = Date.now(),
): Profile | null {
	const parts = token.split(".");
	if (parts.length !== 3 || parts[0] !== "wzn1") return null;
	const [, payload, sig] = parts as [string, string, string];
	const expect = createHmac("sha256", signingKey(apiKey))
		.update(`wzn1.${payload}`)
		.digest();
	const got = Buffer.from(sig, "base64url");
	if (got.length !== expect.length || !timingSafeEqual(got, expect)) return null;
	let data: { k?: unknown; p?: unknown; c?: unknown; e?: unknown };
	try {
		data = JSON.parse(Buffer.from(payload, "base64url").toString());
	} catch {
		return null;
	}
	if (data.k !== kind) return null;
	if (typeof data.p !== "string" || typeof data.c !== "string") return null;
	if (typeof data.e !== "number" || data.e * 1000 < now) return null;
	const profile = store.get(data.p);
	if (!profile || codeId(profile.hash) !== data.c) return null;
	return profile;
}

// ── Who is calling /mcp ────────────────────────────────────────────────────────

export type Principal = { kind: "master" } | { kind: "profile"; label: string };

/**
 * Valid when the Bearer is MCP_API_KEY (existing clients) or a live access
 * token. With no MCP_API_KEY nobody gets in.
 */
export function authenticate(
	token: string | null,
	store: ProfileStore = profiles,
): Principal | null {
	const apiKey = process.env.MCP_API_KEY;
	if (!apiKey) return null;
	if (!token) return null;
	if (safeCompare(token, apiKey)) return { kind: "master" };
	const p = verifyToken(apiKey, token, "a", store);
	return p ? { kind: "profile", label: p.label } : null;
}

/** RFC 9728 / RFC 6750 challenge so clients can discover how to authenticate. */
export function wwwAuthenticate(
	issuer: string,
	mcpPath: string,
	invalidToken = false,
): string {
	const parts = [
		`Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource${mcpPath}"`,
	];
	if (invalidToken) parts.push('error="invalid_token"');
	return parts.join(", ");
}

// ── Brute-force limiter ────────────────────────────────────────────────────────

export class FailureLimiter {
	private hits = new Map<string, number[]>();

	constructor(
		private readonly max: number,
		private readonly windowMs: number,
	) {}

	private recent(key: string, now: number): number[] {
		const kept = (this.hits.get(key) ?? []).filter((t) => t > now - this.windowMs);
		if (kept.length) this.hits.set(key, kept);
		else this.hits.delete(key);
		return kept;
	}

	blocked(key: string, now = Date.now()): boolean {
		return this.recent(key, now).length >= this.max;
	}

	fail(key: string, now = Date.now()): void {
		const kept = this.recent(key, now);
		kept.push(now);
		this.hits.set(key, kept);
		if (this.hits.size > 5000) {
			for (const k of [...this.hits.keys()]) this.recent(k, now);
		}
	}

	clear(): void {
		this.hits.clear();
	}
}

// ── State ──────────────────────────────────────────────────────────────────────

type Pending = {
	codeChallenge: string;
	clientId: string;
	redirectUri: string;
	profile: string;
	codeId: string;
	expiresAt: number;
};

const pendingCodes = new Map<string, Pending>();
const ipFails = new FailureLimiter(FAILS_PER_IP, FAIL_WINDOW_MS);
const allFails = new FailureLimiter(FAILS_GLOBAL, FAIL_WINDOW_MS);

/** Test hook: forget grants and lockouts between cases. */
export function resetOAuthStateForTests(): void {
	pendingCodes.clear();
	ipFails.clear();
	allFails.clear();
}

function prunePending(now: number): void {
	if (pendingCodes.size < 200) return;
	for (const [k, v] of pendingCodes) if (v.expiresAt < now) pendingCodes.delete(k);
}

/** RFC 7636 §4.1: 43-128 characters from the unreserved set. */
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

function verifyS256(verifier: string, challenge: string): boolean {
	const digest = createHash("sha256").update(verifier).digest("base64url");
	return safeCompare(digest, challenge);
}

// ── Pages ──────────────────────────────────────────────────────────────────────

const CSS = `*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;background:#0a0a0a;color:#e0e0e0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:1.5rem}
.card{background:#111;border:1px solid #1e1e1e;border-radius:16px;padding:2rem;max-width:420px;width:100%;text-align:center;box-shadow:0 0 0 1px #000,0 20px 60px rgba(0,0,0,.6)}
.logo{font-size:2.25rem;margin-bottom:1rem}
h1{font-size:1.2rem;font-weight:600;letter-spacing:-.01em;margin-bottom:.25rem}
.sub{color:#555;font-size:.8rem;margin-bottom:1.75rem;letter-spacing:.02em;text-transform:uppercase}
.msg{color:#aaa;font-size:.9rem;line-height:1.6;margin-top:.5rem}
.client-box{background:#0a0a0a;border:1px solid #1a1a1a;border-radius:8px;padding:.75rem 1rem;margin-bottom:1.5rem;text-align:left}
.client-label{color:#444;font-size:.65rem;text-transform:uppercase;letter-spacing:.08em;margin-bottom:.35rem;font-weight:500}
.client-id{font-family:'SF Mono','Fira Code',ui-monospace,monospace;font-size:.78rem;color:#666;word-break:break-all;line-height:1.5}
.scopes{margin-bottom:1.5rem;text-align:left;display:flex;flex-direction:column;gap:.5rem}
.scope{display:flex;align-items:center;gap:.65rem;font-size:.82rem;color:#777}
.dot{width:6px;height:6px;border-radius:50%;background:#22c55e;flex-shrink:0;box-shadow:0 0 6px rgba(34,197,94,.4)}
.dot.warn{background:#f59e0b;box-shadow:0 0 6px rgba(245,158,11,.4)}
.field{text-align:left;margin-bottom:1.25rem}
.field label{display:block;color:#999;font-size:.7rem;text-transform:uppercase;letter-spacing:.08em;margin-bottom:.4rem;font-weight:500}
.field input{width:100%;min-height:48px;padding:.7rem 1rem;border-radius:8px;border:1px solid #2a2a2a;background:#0a0a0a;color:#f0f0f0;font:600 1.05rem ui-monospace,'SF Mono','Fira Code',monospace;letter-spacing:.1em;text-transform:uppercase}
.field input:focus{outline:2px solid #2563eb;outline-offset:1px}
.hint{color:#888;font-size:.82rem;margin-top:.5rem;line-height:1.6}
.err{background:#2a1010;border:1px solid #5b1c1c;color:#f4a4a4;border-radius:8px;padding:.7rem 1rem;margin-bottom:1.25rem;font-size:.88rem;text-align:left}
.actions{display:flex;flex-direction:column;gap:.5rem}
button{width:100%;min-height:46px;padding:.75rem 1rem;border-radius:8px;border:none;font-size:.95rem;font-weight:500;cursor:pointer;letter-spacing:.01em}
.allow{background:#2563eb;color:#fff}
.allow:hover{background:#1d4ed8}
.deny{background:transparent;color:#777;border:1px solid #2a2a2a}
.deny:hover{color:#aaa;border-color:#3a3a3a}`;

function sendHtml(
	res: ServerResponse,
	status: number,
	body: string,
	extra: Record<string, string> = {},
): void {
	res.writeHead(status, {
		"Content-Type": "text/html; charset=utf-8",
		"Cache-Control": "no-store",
		"X-Frame-Options": "DENY",
		"Referrer-Policy": "no-referrer",
		// form-action is deliberately absent: Chrome applies it to the redirect
		// back to the client and would block the hand-off to Claude.
		"Content-Security-Policy":
			"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
		...extra,
	});
	res.end(body);
}

function sendRedirect(res: ServerResponse, location: string): void {
	res.writeHead(302, { Location: location, "Cache-Control": "no-store" });
	res.end();
}

function renderErrorPage(serverName: string, title: string, message: string): string {
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${escHtml(title)} — ${escHtml(serverName)}</title>
<style>${CSS}</style>
</head>
<body>
<div class="card">
<div class="logo">🔌</div>
<h1>${escHtml(title)}</h1>
<p class="msg">${escHtml(message)}</p>
</div>
</body>
</html>`;
}

function renderConsentPage(o: {
	serverName: string;
	clientId: string;
	redirectUri: string;
	codeChallenge: string;
	state: string;
	allowWrites: boolean;
	error?: string;
}): string {
	let host = "";
	try {
		host = new URL(o.redirectUri).host;
	} catch {
		/* validated earlier; keep the page rendering anyway */
	}
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Authorize — ${escHtml(o.serverName)}</title>
<style>${CSS}</style>
</head>
<body>
<div class="card">
<div class="logo">🔌</div>
<h1>${escHtml(o.serverName)}</h1>
<p class="sub">Authorization Request</p>
<div class="client-box">
<div class="client-label">Requesting client</div>
<div class="client-id">${escHtml(o.clientId)}</div>
<div class="client-label" style="margin-top:.6rem">Returns to</div>
<div class="client-id">${escHtml(host)}</div>
</div>
<div class="scopes">
<div class="scope"><span class="dot"></span>Read access to all MCP tools</div>
${o.allowWrites ? '<div class="scope"><span class="dot warn"></span>Write / mutation access enabled</div>' : ""}
</div>
${o.error ? `<div class="err" role="alert">${escHtml(o.error)}</div>` : ""}
<form class="actions" method="POST" action="/oauth/authorize" autocomplete="off">
<input type="hidden" name="client_id" value="${escHtml(o.clientId)}">
<input type="hidden" name="redirect_uri" value="${escHtml(o.redirectUri)}">
<input type="hidden" name="code_challenge" value="${escHtml(o.codeChallenge)}">
<input type="hidden" name="state" value="${escHtml(o.state)}">
<div class="field">
<label for="access_code">Access code <span lang="ar" dir="rtl">· كود الدخول</span></label>
<input id="access_code" name="access_code" type="text" required autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" enterkeyhint="go" maxlength="40" placeholder="XXXX-XXXX-XXXX-XXXX">
<p class="hint" lang="ar" dir="rtl">اكتب كود الدخول اللي اتبعتلك. بتكتبه مرة واحدة بس.</p>
</div>
<button type="submit" name="decision" value="allow" class="allow">Allow Access</button>
<button type="submit" name="decision" value="deny" class="deny" formnovalidate>Deny</button>
</form>
</div>
</body>
</html>`;
}

// ── Request validation ─────────────────────────────────────────────────────────

type AuthReq = {
	clientId: string;
	redirectUri: string;
	codeChallenge: string;
	state: string;
};

/** Same rules for the GET (query) and the POST (form). String = what is wrong. */
function validateAuthReq(get: (key: string) => string | undefined): AuthReq | string {
	const redirectUri = get("redirect_uri");
	if (!redirectUri || !isAllowedRedirect(redirectUri)) {
		return "This redirect address is not allowed for this server.";
	}
	const clientId = get("client_id");
	if (!clientId || clientId.length > 512) return "client_id is missing or too long.";
	const responseType = get("response_type");
	if (responseType !== undefined && responseType !== "code") {
		return "Only response_type=code is supported.";
	}
	const codeChallenge = get("code_challenge");
	if (!codeChallenge || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
		return "A PKCE code_challenge (S256) is required.";
	}
	if ((get("code_challenge_method") ?? "S256") !== "S256") {
		return "Only code_challenge_method=S256 is supported.";
	}
	const state = get("state") ?? "";
	if (state.length > 2048) return "state is too long.";
	return { clientId, redirectUri, codeChallenge, state };
}

function oauthUnavailable(): { status: number; title: string; message: string } | null {
	if (!process.env.MCP_API_KEY) {
		return {
			status: 503,
			title: "Sign-in unavailable",
			message: "This server has no MCP_API_KEY, so it cannot issue tokens.",
		};
	}
	if (profiles.size() === 0) {
		return {
			status: 403,
			title: "Access is closed",
			message: "No access codes are configured. Ask the owner of this server for one.",
		};
	}
	return null;
}

// ── Routes ─────────────────────────────────────────────────────────────────────

export type OAuthCtx = {
	req: IncomingMessage;
	res: ServerResponse;
	url: URL;
	method: string;
	issuer: string;
	serverName: string;
	mcpPath: string;
	allowWrites: boolean;
	sendJson: (
		res: ServerResponse,
		status: number,
		body: unknown,
		headers?: Record<string, string>,
	) => void;
};

/** Returns true when the request was an OAuth route and has been answered. */
export async function handleOAuthRoute(c: OAuthCtx): Promise<boolean> {
	const { pathname } = c.url;

	if (
		c.method === "GET" &&
		(pathname === "/.well-known/oauth-protected-resource" ||
			pathname === `/.well-known/oauth-protected-resource${c.mcpPath}`)
	) {
		c.sendJson(c.res, 200, {
			resource: `${c.issuer}${c.mcpPath}`,
			authorization_servers: [c.issuer],
			bearer_methods_supported: ["header"],
			scopes_supported: ["mcp"],
			resource_name: c.serverName,
		});
		return true;
	}

	if (c.method === "GET" && pathname === "/.well-known/oauth-authorization-server") {
		c.sendJson(c.res, 200, {
			issuer: c.issuer,
			authorization_endpoint: `${c.issuer}/oauth/authorize`,
			token_endpoint: `${c.issuer}/oauth/token`,
			registration_endpoint: `${c.issuer}/register`,
			response_types_supported: ["code"],
			grant_types_supported: ["authorization_code", "refresh_token"],
			code_challenge_methods_supported: ["S256"],
			token_endpoint_auth_methods_supported: ["none"],
			client_id_metadata_document_supported: true,
			scopes_supported: ["mcp"],
		});
		return true;
	}

	if (pathname === "/register" && c.method === "POST") {
		await handleRegister(c);
		return true;
	}
	if (pathname === "/oauth/authorize" && c.method === "GET") {
		handleAuthorizeGet(c);
		return true;
	}
	if (pathname === "/oauth/authorize" && c.method === "POST") {
		await handleAuthorizePost(c);
		return true;
	}
	if (pathname === "/oauth/token" && c.method === "POST") {
		await handleToken(c);
		return true;
	}
	return false;
}

async function readBodyOr413(c: OAuthCtx): Promise<string | null> {
	try {
		return await readLimited(c.req);
	} catch (e) {
		if (e instanceof BodyTooLarge) {
			c.sendJson(c.res, 413, { error: "invalid_request", error_description: "Body too large" }, { Connection: "close" });
			return null;
		}
		throw e;
	}
}

/** RFC 7591. Stateless: client_id is a label; redirect_uri is what is enforced. */
async function handleRegister(c: OAuthCtx): Promise<void> {
	const raw = await readBodyOr413(c);
	if (raw === null) return;
	let body: { redirect_uris?: unknown; client_name?: unknown } = {};
	try {
		body = JSON.parse(raw || "{}");
	} catch {
		c.sendJson(c.res, 400, { error: "invalid_client_metadata", error_description: "Body must be JSON" });
		return;
	}
	const uris = body.redirect_uris;
	if (
		!Array.isArray(uris) ||
		uris.length === 0 ||
		uris.length > 10 ||
		!uris.every((u) => typeof u === "string" && isAllowedRedirect(u))
	) {
		c.sendJson(c.res, 400, {
			error: "invalid_redirect_uri",
			error_description: "Every redirect_uri must be Claude's callback or a loopback address",
		});
		return;
	}
	const clientId = `dcr-${randomBytes(12).toString("hex")}`;
	const name = typeof body.client_name === "string" ? body.client_name.slice(0, 100) : undefined;
	log(`register client=${clientId} name=${clean(name ?? "-", 40)} ip=${clean(clientIp(c.req), 45)}`);
	c.sendJson(c.res, 201, {
		client_id: clientId,
		client_id_issued_at: Math.floor(Date.now() / 1000),
		...(name ? { client_name: name } : {}),
		redirect_uris: uris,
		grant_types: ["authorization_code", "refresh_token"],
		response_types: ["code"],
		token_endpoint_auth_method: "none",
	});
}

function handleAuthorizeGet(c: OAuthCtx): void {
	const down = oauthUnavailable();
	if (down) {
		sendHtml(c.res, down.status, renderErrorPage(c.serverName, down.title, down.message));
		return;
	}
	const p = c.url.searchParams;
	const r = validateAuthReq((k) => p.get(k) ?? undefined);
	if (typeof r === "string") {
		sendHtml(c.res, 400, renderErrorPage(c.serverName, "Invalid request", r));
		return;
	}
	sendHtml(c.res, 200, renderConsentPage({ serverName: c.serverName, ...r, allowWrites: c.allowWrites }));
}

async function handleAuthorizePost(c: OAuthCtx): Promise<void> {
	const raw = await readBodyOr413(c);
	if (raw === null) return;
	const form = parseForm(raw);

	const down = oauthUnavailable();
	if (down) {
		sendHtml(c.res, down.status, renderErrorPage(c.serverName, down.title, down.message));
		return;
	}
	const r = validateAuthReq((k) => form[k]);
	if (typeof r === "string") {
		sendHtml(c.res, 400, renderErrorPage(c.serverName, "Invalid request", r));
		return;
	}

	if (form.decision !== "allow") {
		const u = new URL(r.redirectUri);
		u.searchParams.set("error", "access_denied");
		if (r.state) u.searchParams.set("state", r.state);
		sendRedirect(c.res, u.toString());
		return;
	}

	const ip = clientIp(c.req);
	if (ipFails.blocked(ip) || allFails.blocked("*")) {
		log(`locked ip=${clean(ip, 45)}`);
		sendHtml(
			c.res,
			429,
			renderConsentPage({
				serverName: c.serverName,
				...r,
				allowWrites: c.allowWrites,
				error: "Too many attempts. Try again in 10 minutes · حاول تاني بعد 10 دقايق",
			}),
			{ "Retry-After": "600" },
		);
		return;
	}

	const profile = profiles.findByCode(form.access_code ?? "");
	if (!profile) {
		ipFails.fail(ip);
		allFails.fail("*");
		log(`wrong code ip=${clean(ip, 45)} client=${clean(r.clientId, 40)}`);
		sendHtml(
			c.res,
			403,
			renderConsentPage({
				serverName: c.serverName,
				...r,
				allowWrites: c.allowWrites,
				error: "Wrong access code · الكود غلط",
			}),
		);
		return;
	}

	const now = Date.now();
	prunePending(now);
	const code = randomBytes(24).toString("base64url");
	pendingCodes.set(code, {
		codeChallenge: r.codeChallenge,
		clientId: r.clientId,
		redirectUri: r.redirectUri,
		profile: profile.label,
		codeId: codeId(profile.hash),
		expiresAt: now + PENDING_CODE_TTL_MS,
	});
	log(`grant profile=${profile.label} client=${clean(r.clientId, 40)} ip=${clean(ip, 45)}`);

	const u = new URL(r.redirectUri);
	u.searchParams.set("code", code);
	if (r.state) u.searchParams.set("state", r.state);
	sendRedirect(c.res, u.toString());
}

function issueTokens(apiKey: string, profile: Profile) {
	return {
		access_token: mintToken(apiKey, "a", profile, ACCESS_TOKEN_TTL_S),
		token_type: "bearer",
		expires_in: ACCESS_TOKEN_TTL_S,
		refresh_token: mintToken(apiKey, "r", profile, REFRESH_TOKEN_TTL_S),
		scope: "mcp",
	};
}

async function handleToken(c: OAuthCtx): Promise<void> {
	const raw = await readBodyOr413(c);
	if (raw === null) return;
	const form = parseForm(raw);
	const apiKey = process.env.MCP_API_KEY;
	if (!apiKey) {
		c.sendJson(c.res, 503, { error: "temporarily_unavailable", error_description: "Server has no MCP_API_KEY" });
		return;
	}
	const bad = (description: string) =>
		c.sendJson(c.res, 400, { error: "invalid_grant", error_description: description });

	if (form.grant_type === "authorization_code") {
		const stored = form.code ? pendingCodes.get(form.code) : undefined;
		if (form.code) pendingCodes.delete(form.code); // single use, even when the rest fails
		if (!stored || stored.expiresAt < Date.now()) {
			bad("Code not found or expired");
			return;
		}
		if (
			!form.code_verifier ||
			!VERIFIER_RE.test(form.code_verifier) ||
			!verifyS256(form.code_verifier, stored.codeChallenge)
		) {
			bad("PKCE code_verifier mismatch");
			return;
		}
		if (form.redirect_uri !== undefined && form.redirect_uri !== stored.redirectUri) {
			bad("redirect_uri does not match the authorization request");
			return;
		}
		if (form.client_id !== undefined && form.client_id !== stored.clientId) {
			bad("client_id does not match the authorization request");
			return;
		}
		const profile = profiles.get(stored.profile);
		if (!profile || codeId(profile.hash) !== stored.codeId) {
			bad("Access was revoked");
			return;
		}
		log(`token profile=${profile.label} grant=authorization_code`);
		c.sendJson(c.res, 200, issueTokens(apiKey, profile), { Pragma: "no-cache" });
		return;
	}

	if (form.grant_type === "refresh_token") {
		const profile = form.refresh_token ? verifyToken(apiKey, form.refresh_token, "r") : null;
		if (!profile) {
			bad("Refresh token is invalid, expired or revoked");
			return;
		}
		log(`token profile=${profile.label} grant=refresh_token`);
		c.sendJson(c.res, 200, issueTokens(apiKey, profile), { Pragma: "no-cache" });
		return;
	}

	c.sendJson(c.res, 400, { error: "unsupported_grant_type" });
}
