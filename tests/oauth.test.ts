import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	FailureLimiter,
	ProfileStore,
	authenticate,
	codeId,
	generateAccessCode,
	hashCode,
	isAllowedRedirect,
	mintToken,
	normalizeCode,
	safeCompare,
	verifyToken,
	wwwAuthenticate,
	type Profile,
} from "../src/mcp/oauth";

const API_KEY = "test-master-key-0123456789abcdef";

let dir: string;
let file: string;
let store: ProfileStore;
const savedKey = process.env.MCP_API_KEY;
const savedFile = process.env.MCP_ACCESS_FILE;

function writeProfiles(profiles: Record<string, { hash: string }>): void {
	writeFileSync(file, JSON.stringify({ profiles }));
}

function agent_one(code = "ABCD-EFGH-JKMN-PQRS"): Profile {
	return { label: "agent_one", hash: hashCode(code) };
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "oauth-"));
	file = join(dir, "access.json");
	store = new ProfileStore(() => file);
	process.env.MCP_API_KEY = API_KEY;
	process.env.MCP_ACCESS_FILE = file;
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
	if (savedKey === undefined) delete process.env.MCP_API_KEY;
	else process.env.MCP_API_KEY = savedKey;
	if (savedFile === undefined) delete process.env.MCP_ACCESS_FILE;
	else process.env.MCP_ACCESS_FILE = savedFile;
	delete process.env.MCP_EXTRA_REDIRECTS;
});

describe("isAllowedRedirect", () => {
	test("accepts Claude's callbacks and loopback", () => {
		for (const u of [
			"https://claude.ai/api/mcp/auth_callback",
			"https://claude.com/api/mcp/auth_callback",
			"http://localhost:53682/callback",
			"http://127.0.0.1:8080/oauth/callback",
			"http://[::1]:9000/cb",
		]) {
			expect(isAllowedRedirect(u)).toBe(true);
		}
	});

	test("rejects everything an attacker would try", () => {
		for (const u of [
			"",
			"https://evil.example/api/mcp/auth_callback",
			"https://claude.ai.evil.example/api/mcp/auth_callback",
			"https://evilclaude.ai/api/mcp/auth_callback",
			"https://claude.ai@evil.example/api/mcp/auth_callback",
			"https://claude.ai:443@evil.example/",
			"https://evil.example/?u=https://claude.ai/api/mcp/auth_callback",
			"https://evil.example/#https://claude.ai/api/mcp/auth_callback",
			"https://claude.ai/api/mcp/auth_callback/extra",
			"https://claude.ai/api/mcp/auth_callback?x=1",
			"https://claude.ai/api/mcp/auth_callback#frag",
			"https://claude.ai/",
			"http://claude.ai/api/mcp/auth_callback",
			"http://localhost.evil.example/cb",
			"http://127.0.0.1.evil.example/cb",
			"http://evil.example/cb",
			"//claude.ai/api/mcp/auth_callback",
			"javascript:alert(1)",
			"data:text/html,<script>alert(1)</script>",
			"ftp://127.0.0.1/cb",
			"https://localhost/cb",
			`https://claude.ai/${"a".repeat(3000)}`,
		]) {
			expect(isAllowedRedirect(u)).toBe(false);
		}
		expect(isAllowedRedirect(null)).toBe(false);
		expect(isAllowedRedirect(undefined)).toBe(false);
	});

	test("MCP_EXTRA_REDIRECTS adds exact https callbacks only", () => {
		process.env.MCP_EXTRA_REDIRECTS = "https://app.example/cb, https://other.example/cb";
		expect(isAllowedRedirect("https://app.example/cb")).toBe(true);
		expect(isAllowedRedirect("https://app.example/cb2")).toBe(false);
		expect(isAllowedRedirect("https://app.example/cb?x=1")).toBe(false);
	});
});

describe("access codes", () => {
	test("generated codes are 16 symbols in 4 groups, no look-alikes", () => {
		for (let i = 0; i < 200; i++) {
			const c = generateAccessCode();
			expect(c).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
		}
		expect(new Set(Array.from({ length: 200 }, generateAccessCode)).size).toBe(200);
	});

	test("typing variants hash the same", () => {
		const h = hashCode("ABCD-EFGH-JKMN-PQRS");
		expect(hashCode("abcd efgh jkmn pqrs")).toBe(h);
		expect(hashCode("  abcdefghjkmnpqrs ")).toBe(h);
		expect(hashCode("ABCD-EFGH-JKMN-PQRS\n")).toBe(h);
		expect(normalizeCode("o0Il1")).toBe("00111");
		expect(hashCode("ABCD-EFGH-JKMN-PQRT")).not.toBe(h);
	});

	test("findByCode picks the right person and nobody for a wrong code", () => {
		writeProfiles({
			agent_one: { hash: hashCode("AAAA-BBBB-CCCC-DDDD") },
			sara: { hash: hashCode("EEEE-FFFF-GGGG-HHHH") },
		});
		expect(store.findByCode("eeee ffff gggg hhhh")?.label).toBe("sara");
		expect(store.findByCode("AAAA-BBBB-CCCC-DDDD")?.label).toBe("agent_one");
		expect(store.findByCode("AAAA-BBBB-CCCC-DDDE")).toBeUndefined();
		expect(store.findByCode("")).toBeUndefined();
	});
});

describe("ProfileStore", () => {
	test("missing file = closed", () => {
		expect(store.size()).toBe(0);
		expect(store.findByCode("anything")).toBeUndefined();
	});

	test("picks up edits without a restart", async () => {
		writeProfiles({});
		expect(store.size()).toBe(0);
		await Bun.sleep(5);
		writeProfiles({ agent_one: { hash: hashCode("ABCD-EFGH-JKMN-PQRS") } });
		expect(store.size()).toBe(1);
	});

	test("ignores malformed entries and survives bad JSON", () => {
		writeProfiles({
			"BAD LABEL": { hash: hashCode("x") },
			ok: { hash: "not-a-hash" },
			good: { hash: hashCode("ABCD-EFGH-JKMN-PQRS") },
		});
		expect(store.list().map((p) => p.label)).toEqual(["good"]);
		writeFileSync(file, "{ not json");
		const fresh = new ProfileStore(() => file);
		expect(fresh.size()).toBe(0);
	});
});

describe("tokens", () => {
	beforeEach(() => writeProfiles({ agent_one: { hash: agent_one().hash } }));

	test("round trip", () => {
		const t = mintToken(API_KEY, "a", agent_one(), 60);
		expect(verifyToken(API_KEY, t, "a", store)?.label).toBe("agent_one");
	});

	test("an access token is not a refresh token and vice versa", () => {
		const a = mintToken(API_KEY, "a", agent_one(), 60);
		const r = mintToken(API_KEY, "r", agent_one(), 60);
		expect(verifyToken(API_KEY, a, "r", store)).toBeNull();
		expect(verifyToken(API_KEY, r, "a", store)).toBeNull();
	});

	test("tampering breaks it", () => {
		const t = mintToken(API_KEY, "a", agent_one(), 60);
		const [h, p, s] = t.split(".") as [string, string, string];
		const forged = Buffer.from(
			JSON.stringify({ k: "a", p: "agent_two", c: codeId(agent_one().hash), e: 9999999999 }),
		).toString("base64url");
		expect(verifyToken(API_KEY, `${h}.${forged}.${s}`, "a", store)).toBeNull();
		expect(verifyToken(API_KEY, `${h}.${p}.${s.slice(0, -2)}AA`, "a", store)).toBeNull();
		expect(verifyToken(API_KEY, `${h}.${p}.`, "a", store)).toBeNull();
		expect(verifyToken(API_KEY, `x.${p}.${s}`, "a", store)).toBeNull();
	});

	test("garbage never throws", () => {
		for (const g of ["", ".", "..", "wzn1", "wzn1.a.b", "wzn1..", "wzn1.%%%.%%%", "a".repeat(100000), "\u0000\u0001"]) {
			expect(verifyToken(API_KEY, g, "a", store)).toBeNull();
		}
	});

	test("expired", () => {
		const t = mintToken(API_KEY, "a", agent_one(), 60, Date.now() - 120_000);
		expect(verifyToken(API_KEY, t, "a", store)).toBeNull();
	});

	test("revoked when the person is removed", () => {
		const t = mintToken(API_KEY, "a", agent_one(), 60);
		writeProfiles({});
		expect(verifyToken(API_KEY, t, "a", store)).toBeNull();
	});

	test("revoked when the code is rotated", async () => {
		const t = mintToken(API_KEY, "a", agent_one(), 60);
		await Bun.sleep(5);
		writeProfiles({ agent_one: { hash: hashCode("NEW0-CODE-0000-1111") } });
		expect(verifyToken(API_KEY, t, "a", store)).toBeNull();
	});

	test("another person's removal does not touch mine", async () => {
		writeProfiles({
			agent_one: { hash: agent_one().hash },
			sara: { hash: hashCode("EEEE-FFFF-GGGG-HHHH") },
		});
		const t = mintToken(API_KEY, "a", agent_one(), 60);
		await Bun.sleep(5);
		writeProfiles({ agent_one: { hash: agent_one().hash } });
		expect(verifyToken(API_KEY, t, "a", store)?.label).toBe("agent_one");
	});

	test("rotating MCP_API_KEY invalidates every token", () => {
		const t = mintToken(API_KEY, "a", agent_one(), 60);
		expect(verifyToken("a-different-master-key-0123456789ab", t, "a", store)).toBeNull();
	});

	test("two tokens for the same person differ", () => {
		expect(mintToken(API_KEY, "a", agent_one(), 60)).not.toBe(mintToken(API_KEY, "a", agent_one(), 60));
	});
});

describe("authenticate", () => {
	beforeEach(() => writeProfiles({ agent_one: { hash: agent_one().hash } }));

	test("master key", () => {
		expect(authenticate(API_KEY, store)).toEqual({ kind: "master" });
	});

	test("access token", () => {
		const t = mintToken(API_KEY, "a", agent_one(), 60);
		expect(authenticate(t, store)).toEqual({ kind: "profile", label: "agent_one" });
	});

	test("refresh token is not accepted as a Bearer", () => {
		expect(authenticate(mintToken(API_KEY, "r", agent_one(), 60), store)).toBeNull();
	});

	test("nothing, wrong, near-miss", () => {
		expect(authenticate(null, store)).toBeNull();
		expect(authenticate("", store)).toBeNull();
		expect(authenticate("nope", store)).toBeNull();
		expect(authenticate(`${API_KEY}x`, store)).toBeNull();
		expect(authenticate(API_KEY.slice(0, -1), store)).toBeNull();
	});

	test("no MCP_API_KEY = closed", () => {
		delete process.env.MCP_API_KEY;
		expect(authenticate(null, store)).toBeNull();
		expect(authenticate("anything", store)).toBeNull();
	});
});

describe("safeCompare", () => {
	test("equal / different / length / multibyte", () => {
		expect(safeCompare("abc", "abc")).toBe(true);
		expect(safeCompare("abc", "abd")).toBe(false);
		expect(safeCompare("abc", "abcd")).toBe(false);
		expect(safeCompare("", "")).toBe(true);
		expect(safeCompare("é".repeat(40), "é".repeat(39) + "e")).toBe(false);
		expect(safeCompare("é".repeat(40), "é".repeat(40))).toBe(true);
	});
});

describe("FailureLimiter", () => {
	test("blocks at the limit and recovers after the window", () => {
		const l = new FailureLimiter(3, 1000);
		const t0 = 1_000_000;
		expect(l.blocked("ip", t0)).toBe(false);
		l.fail("ip", t0);
		l.fail("ip", t0 + 1);
		expect(l.blocked("ip", t0 + 2)).toBe(false);
		l.fail("ip", t0 + 2);
		expect(l.blocked("ip", t0 + 3)).toBe(true);
		expect(l.blocked("other", t0 + 3)).toBe(false);
		expect(l.blocked("ip", t0 + 999)).toBe(true);
		expect(l.blocked("ip", t0 + 1000)).toBe(false); // the oldest failure aged out: 2 < 3
	});
});

describe("wwwAuthenticate", () => {
	test("points at the protected-resource metadata for this path", () => {
		expect(wwwAuthenticate("https://mcp.example", "/mcp")).toBe(
			'Bearer resource_metadata="https://mcp.example/.well-known/oauth-protected-resource/mcp"',
		);
		expect(wwwAuthenticate("https://mcp.example", "/mcp", true)).toContain('error="invalid_token"');
	});
});
