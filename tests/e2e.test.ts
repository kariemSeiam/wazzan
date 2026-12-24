import { afterAll, beforeAll, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "e2e-"));
const env = { ...process.env, WAZZAN_HOME: join(root, "home") };
const port = 20_000 + Math.floor(Math.random() * 20_000);
const base = `http://127.0.0.1:${port}`;
let server: ReturnType<typeof Bun.spawn>;

function cli(...args: string[]): { code: number; out: string } {
	const r = Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli.ts"), ...args], { env });
	return { code: r.exitCode ?? -1, out: r.stdout.toString() + r.stderr.toString() };
}

beforeAll(async () => {
	expect(cli("init").code).toBe(0);
	server = Bun.spawn(["bun", join(import.meta.dir, "../src/cli.ts"), "serve", "--port", String(port)], { env, stdout: "ignore", stderr: "ignore" });
	for (let i = 0; i < 300; i++) {
		if (await fetch(`${base}/health`).then((r) => r.ok, () => false)) return;
		await Bun.sleep(100);
	}
	throw new Error("the server did not start");
}}, 60_000);
afterAll(() => { server?.kill(); rmSync(root, { recursive: true, force: true }); });

test("the queue is closed without a token", async () => {
	const r = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
	expect(r.status).toBe(401);
});

test("the server answers on loopback only", async () => {
	const outside = Object.values(networkInterfaces()).flat().find((a) => a && !a.internal && a.family === "IPv4")?.address;
	if (!outside) return;
	expect(await fetch(`http://${outside}:${port}/health`).then(() => "reached", () => "refused")).toBe("refused");
});

test("one job, from the owner's file to the owner's yes, over real MCP", async () => {
	const repo = join(root, "repo");
	expect(Bun.spawnSync(["bash", "-c", `git init -q -b main ${repo} && cd ${repo} && git config user.name Owner && git config user.email o@example.com && git commit -q --allow-empty -m base`]).exitCode).toBe(0);
	writeFileSync(join(root, "job.json"), JSON.stringify({
		title: "Say hello", project: "demo", kind: "build", why: "to prove the loop", do: "add hello.txt",
		done_when: ["hello.txt says hello"], checks: ["grep -q hello hello.txt"], repo,
	}));
	const id = cli("add", join(root, "job.json")).out.trim();
	const client = new Client({ name: "e2e", version: "1" });
	const key = readFileSync(join(root, "home/key"), "utf8");
	await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
	const call = async (name: string, args = {}) => ((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0]?.text ?? "";

	expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["take", "run", "note", "deliver"]);
	const brief = await call("take");
	expect(brief).toContain(`JOB ${id}`);
	const held = { job: id, lease: brief.match(/lease: (\w+)/)?.[1] };
	const said = { ...held, summary: "added hello.txt with the greeting in it", not_verified: "nothing else was looked at", evidence: ["run.txt"] };
	expect(await call("deliver", { ...said, commit: "0".repeat(40) })).toContain("no commit was added");
	const ran = await call("run", { ...held, command: "cd /job/work && echo hello > hello.txt && git add -A && git commit -qm hello && cat hello.txt > ../evidence/run.txt && git rev-parse HEAD" });
	expect(ran).toStartWith("exit 0");
	expect(await call("deliver", { ...said, commit: ran.trim().split("\n").at(-1) })).toStartWith("DELIVERED");
	let shown = "";
	for (let i = 0; i < 50 && !shown.includes("checked"); i++) { await Bun.sleep(100); shown = cli("show", id).out; }
	expect(shown).toContain("PASS (0)  grep -q hello hello.txt");
	expect(cli("review", id, "accept", "read it").code).toBe(0);
	expect(cli("list").out).toContain("accepted");
	expect(await call("take")).toStartWith("EMPTY");
	await client.close();
}, 30_000);
