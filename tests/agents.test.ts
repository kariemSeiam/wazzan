/** Several agents on one queue: each has a name in the history and sees only its own projects. */
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashCode, mintToken, profiles } from "../src/mcp/oauth";
import { serveMcp } from "../src/mcp/serve";
import { Queue } from "../src/queue";
import { agentFor, makeTools } from "../src/tools";

const root = mkdtempSync(join(tmpdir(), "wazzan-agents-"));
const KEY = "k".repeat(64);
const PORT = 20000 + Math.floor(Math.random() * 20000);
const accessFile = join(root, "access.json");
const saved = { key: process.env.MCP_API_KEY, file: process.env.MCP_ACCESS_FILE };
let q: Queue;
let n = 0;

const add = (project: string, priority = 0) => q.add({
	title: `work on ${project}`, project, priority, kind: "study", why: "a reason", do: "a thing", done_when: ["it is done"], checks: ["true"],
});
type Row = { who: string; kind: string; data: string };
const history = (job: string) => q.db.query<Row, [string]>("SELECT who, kind, data FROM events WHERE job=? ORDER BY seq").all(job);
const agents = (job: string) => history(job).filter((e) => e.who === "agent").map((e) => [e.kind, JSON.parse(e.data).agent]);
const as = (name: string, projects: () => string[] | undefined = () => undefined) => {
	const tools = makeTools(q, { name, projects });
	return async (tool: string, args: Record<string, unknown> = {}) =>
		(await tools.find((t) => t.name === tool)!.handler(args as never)).content[0]!.text;
};
const held = (brief: string) => ({ job: brief.match(/JOB (j_\w+)/)![1]!, lease: brief.match(/lease: (\w+)/)![1]! });
const access = (p: Record<string, unknown>) => writeFileSync(accessFile, JSON.stringify({ profiles: p, stamp: "x".repeat(n++) }));

beforeAll(async () => {
	process.env.MCP_API_KEY = KEY;
	process.env.MCP_ACCESS_FILE = accessFile;
	access({});
	await serveMcp({
		name: "wazzan", version: "0", allowWrites: true, transport: { kind: "http", port: PORT, path: "/mcp" },
		tools: (principal) => makeTools(q, agentFor(principal)),
	});
});
beforeEach(() => { q = new Queue(join(root, `home${n++}`), { autoCheck: false }); });
afterAll(() => {
	for (const [k, v] of [["MCP_API_KEY", saved.key], ["MCP_ACCESS_FILE", saved.file]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v;
	rmSync(root, { recursive: true, force: true });
});

test("every line an agent writes in the history carries its name", async () => {
	const id = add("shop");
	const alice = as("alice");
	const h = held(await alice("take"));
	await alice("note", { ...h, note: "half way" });
	await alice("deliver", { ...h, summary: "too short", not_verified: "", evidence: [] });
	expect(agents(id)).toEqual([["take", "alice"], ["note", "alice"], ["deliver.refused", "alice"]]);
	expect(history(id)[0]!.who).toBe("owner");
});

test("a lease works only for the agent that took it", async () => {
	const id = add("shop");
	const h = held(await as("alice")("take"));
	expect(await as("bob")("note", { ...h, note: "mine now" })).toStartWith("REFUSED");
	expect(await as("bob")("run", { ...h, command: "true" })).toStartWith("REFUSED");
	expect(await as("alice")("note", { ...h, note: "still mine" })).toBe("Noted.");
	expect(agents(id).every(([, name]) => name === "alice")).toBe(true);
});

test("an agent takes only from its projects, in the same order as before", async () => {
	const low = add("shop");
	const high = add("shop", 5);
	const other = add("bank", 9);
	const alice = as("alice", () => ["shop"]);
	expect(await alice("take")).toContain(high);
	expect(await alice("take")).toContain(low);
	expect(await alice("take")).toStartWith("EMPTY");
	expect(await as("nobody", () => [])("take")).toStartWith("EMPTY");
	expect(await as("bob")("take")).toContain(other);
});

test("losing a project stops the work in it", async () => {
	add("shop");
	let mine = ["shop"];
	const alice = as("alice", () => mine);
	const h = held(await alice("take"));
	mine = ["bank"];
	expect(await alice("note", { ...h, note: "going on" })).toStartWith("REFUSED");
});

test("a disconnected agent loses its job and gets no other", async () => {
	add("shop");
	const waiting = add("bank");
	access({ eve: { hash: hashCode("E") } });
	const eve = makeTools(q, agentFor({ kind: "profile", label: "eve" }));
	const call = async (name: string, args = {}) => (await eve.find((t) => t.name === name)!.handler(args as never)).content[0]!.text;
	const h = held(await call("take"));
	access({});
	expect(await call("note", { ...h, note: "still here" })).toStartWith("REFUSED");
	expect(await call("take")).toStartWith("EMPTY");
	expect(q.job(waiting).state).toBe("queued");
	expect(q.take(agentFor({ kind: "master" }))).toContain(waiting);
});

test("a damaged projects list closes the door instead of opening it", () => {
	const hash = hashCode("A");
	access({ text: { hash, projects: "shop" }, mixed: { hash, projects: ["shop", 1] }, nul: { hash, projects: null }, good: { hash, projects: ["shop"] }, all: { hash } });
	expect(profiles.list().map((p) => p.label).sort()).toEqual(["all", "good"]);
	expect(profiles.get("good")?.projects).toEqual(["shop"]);
	expect(profiles.get("all")?.projects).toBeUndefined();
});

const token = (label: string) => mintToken(KEY, "a", profiles.get(label)!, 600);
async function rpc(bearer: string, body: unknown, session?: string) {
	const r = await fetch(`http://127.0.0.1:${PORT}/mcp`, {
		method: "POST", body: JSON.stringify(body),
		headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...(session ? { "mcp-session-id": session } : {}) },
	});
	return { status: r.status, session: r.headers.get("mcp-session-id") ?? undefined, text: await r.text() };
}
const hello = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
const tool = (name: string, args = {}) => ({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } });

test("over HTTP the name comes from the token, and a change of projects needs no restart", async () => {
	const shop = add("shop");
	const bank = add("bank", 9);
	access({ alice: { hash: hashCode("A"), projects: ["shop"] } });
	const a = token("alice");
	const { session } = await rpc(a, hello);
	expect((await rpc(a, tool("take"), session)).text).toContain(shop);
	expect(agents(shop)).toEqual([["take", "alice"]]);
	expect((await rpc(a, tool("take"), session)).text).toContain("EMPTY");
	access({ alice: { hash: hashCode("A"), projects: ["shop", "bank"] } });
	expect((await rpc(a, tool("take"), session)).text).toContain(bank);
});

test("a session belongs to the agent that opened it", async () => {
	const id = add("shop");
	access({ alice: { hash: hashCode("A") }, bob: { hash: hashCode("B") } });
	const { session } = await rpc(token("alice"), hello);
	const stolen = await rpc(token("bob"), tool("take"), session);
	expect(stolen.status).toBeGreaterThanOrEqual(400);
	expect(agents(id)).toEqual([]);
});

const cli = (home: string, ...args: string[]) => {
	const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli.ts"), ...args], { env: { ...process.env, WAZZAN_HOME: home } });
	return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
};

test("the owner connects an agent to projects and disconnects it", () => {
	const home = join(root, `cli${n++}`);
	const read = () => JSON.parse(readFileSync(join(home, "access.json"), "utf8")).profiles;
	cli(home, "init");
	expect(cli(home, "connect", "alice", "--projects", "shop, bank").code).toBe(0);
	expect(read().alice.projects).toEqual(["shop", "bank"]);
	const before = read().alice.hash;
	expect(cli(home, "connect", "alice").code).toBe(0); // a new code, never wider access
	expect(read().alice.hash).not.toBe(before);
	expect(read().alice.projects).toEqual(["shop", "bank"]);
	expect(cli(home, "connect", "alice", "--projects", "*").code).toBe(0);
	expect(read().alice.projects).toBeUndefined();
	expect(cli(home, "connect", "bob", "--projects", " , ").code).toBe(1);
	expect(cli(home, "connect", "bob", "--projects").code).toBe(1);
	expect(cli(home, "connect", "master").code).toBe(1);
	expect(read().bob).toBeUndefined();
	expect(cli(home, "disconnect", "alice").code).toBe(0);
	expect(read()).toEqual({});
	expect(cli(home, "disconnect", "alice").code).toBe(1);
}, 60_000);
