#!/usr/bin/env bun
/** The owner's side: queue work, serve it to agents, review what comes back. */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { generateAccessCode, hashCode, profiles } from "./mcp/oauth";
import { type CheckResult, Queue, Refused, type Spec } from "./queue";
import { LIMITS, sandboxProblem } from "./sandbox";

const HELP = `wazzan: agents take the work, your machine checks it

  wazzan init                          create the home directory and its key
  wazzan connect <name> [--projects a,b]
                                       print a new access code for one agent (shown once).
                                       --projects limits it to those projects; * opens all.
                                       Without the flag an agent that exists keeps its projects.
  wazzan disconnect <name>             remove the agent: its code and tokens stop working
  wazzan serve [--url <public https>]  serve the queue on 127.0.0.1 (--port, default 3737)
  wazzan add <job.json>                queue a job
  wazzan list
  wazzan show <id>                     the delivery, the check results and the history
  wazzan diff <id>                      what the delivered commit changes
  wazzan review <id> accept|changes|reject "<why>" [--lesson "<rule>"]
  wazzan fetch <id>                     bring accepted work into your repository as branch job/<id>

Home: $WAZZAN_HOME, default ~/.wazzan`;

const home = process.env.WAZZAN_HOME ?? join(homedir(), ".wazzan");
const keyFile = join(home, "key");
const accessFile = join(home, "access.json");

function flag(args: string[], name: string): string | undefined {
	const i = args.indexOf(name);
	return i === -1 ? undefined : args[i + 1];
}
function need(value: string | undefined, what: string): string {
	if (!value) throw new Refused(`missing ${what}. Run wazzan with no arguments for help.`);
	return value;
}
function openQueue(): Queue {
	if (!existsSync(keyFile)) throw new Refused(`no queue in ${home}. Run: wazzan init`);
	return new Queue(home, {
		toolchains: (process.env.WAZZAN_TOOLCHAINS ?? "").split(":").filter(Boolean),
		limits: {
			memoryMb: size("WAZZAN_MEMORY_MB", LIMITS.memoryMb),
			processes: size("WAZZAN_PROCESSES", LIMITS.processes),
			diskFloorMb: size("WAZZAN_DISK_FLOOR_MB", LIMITS.diskFloorMb),
		},
	});
}
function size(name: string, fallback: number): number {
	const raw = process.env[name];
	if (raw === undefined) return fallback;
	if (!/^[1-9]\d*$/.test(raw)) throw new Refused(`${name} is a whole number above 0`);
	return Number(raw);
}
type Access = { profiles: Record<string, { hash: string; projects?: unknown; [k: string]: unknown }> };
const validProjects = (x: unknown): x is string[] => Array.isArray(x) && x.every((p) => typeof p === "string" && p.trim() !== "");
function readAccess(): Access {
	const access = JSON.parse(readFileSync(accessFile, "utf8")) as Access;
	if (!access.profiles || typeof access.profiles !== "object") throw new Refused(`${accessFile} has no "profiles"`);
	return access;
}
function writeAccess(access: Access): void {
	writeFileSync(accessFile, `${JSON.stringify(access, null, 2)}\n`, { mode: 0o600 });
}
const agentOf = (data: string): string => {
	try {
		const a = JSON.parse(data).agent;
		return typeof a === "string" ? plain(a) : "";
	} catch {
		return "";
	}
};
/** Agent text goes to the owner's terminal, so it may not move the cursor or hide lines. */
const plain = (s: string) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "\ufffd");

async function main([command, ...args]: string[]): Promise<void> {
	switch (command) {
		case "init": {
			mkdirSync(home, { recursive: true, mode: 0o700 });
			if (existsSync(keyFile)) throw new Refused(`${home} already has a queue`);
			writeFileSync(keyFile, randomBytes(32).toString("hex"), { mode: 0o600 });
			writeFileSync(accessFile, '{"profiles":{}}\n', { mode: 0o600 });
			console.log(`Created ${home}`);
			if (sandboxProblem()) console.log(`Fix this before you serve: ${sandboxProblem()}`);
			return;
		}
		case "connect": {
			openQueue();
			const name = need(args[0], "a name for the agent");
			if (name === "master") throw new Refused('"master" is the name of the server key. Pick another name.');
			if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name)) throw new Refused("the name is lowercase letters, digits, - and _");
			let projects: string[] | undefined | null = null; // null: the flag was not given
			if (args.includes("--projects")) {
				const raw = need(flag(args, "--projects"), "the projects after --projects (a,b or *)");
				const list = raw.split(",").map((x) => x.trim()).filter(Boolean);
				if (list.length === 0) throw new Refused("--projects needs at least one project name, or * for all");
				if (list.includes("*") && list.length > 1) throw new Refused("* opens all projects and stands alone");
				projects = list[0] === "*" ? undefined : list;
			}
			const access = readAccess();
			const old = access.profiles[name];
			if (projects === null && old && old.projects !== undefined && !validProjects(old.projects))
				throw new Refused(`${name} has a damaged projects list. Say what it gets: --projects a,b or --projects *`);
			const code = generateAccessCode();
			const { projects: kept, ...rest } = old ?? {};
			const next = (projects === null ? kept : projects) as string[] | undefined;
			access.profiles[name] = { ...rest, hash: hashCode(code), ...(next === undefined ? {} : { projects: next }) };
			writeAccess(access);
			console.log(`Access code for ${name} (shown once): ${code}`);
			console.log(next === undefined ? `${name} sees all projects.` : `${name} sees only: ${next.join(", ")}`);
			return;
		}
		case "disconnect": {
			openQueue();
			const name = need(args[0], "the name of the agent");
			const access = readAccess();
			if (!Object.hasOwn(access.profiles, name)) throw new Refused(`no agent called ${name}`);
			delete access.profiles[name];
			writeAccess(access);
			console.log(`${name} is disconnected. Its code and its tokens no longer work.`);
			return;
		}
		case "serve": {
			const problem = sandboxProblem();
			if (problem) throw new Refused(problem);
			const queue = openQueue();
			const port = Number(flag(args, "--port") ?? 3737);
			process.env.MCP_API_KEY = readFileSync(keyFile, "utf8").trim();
			process.env.MCP_ACCESS_FILE = accessFile;
			process.env.MCP_ISSUER = flag(args, "--url") ?? `http://127.0.0.1:${port}`;
			for (const c of queue.resume()) c.catch((e) => process.stderr.write(`[queue] ${e}\n`));
			// Loaded only here: the MCP packages are slow to start and no other command needs them.
			const [{ serveMcp }, { INSTRUCTIONS, makeTools }] = await Promise.all([import("./mcp/serve"), import("./tools")]);
			await serveMcp({
				name: "wazzan", version: "0.0.0", instructions: INSTRUCTIONS, tools: (principal) => makeTools(queue, principal.kind === "master"
					? { name: "master", projects: () => undefined }
					: { name: principal.label, projects: () => profiles.get(principal.label)?.projects }),
				
				allowWrites: true, transport: { kind: "http", port, path: "/mcp" },
			});
			return;
		}
		case "add":
			console.log(openQueue().add(JSON.parse(readFileSync(need(args[0], "the job file"), "utf8")) as Spec));
			return;
		case "list":
			for (const r of openQueue().list()) console.log(`${r.id}  ${r.state.padEnd(9)}  ${r.kind}  ${r.project}  ${r.title}`);
			return;
		case "show": {
			const queue = openQueue();
			const r = queue.job(need(args[0], "the job id"));
			console.log(`${r.id}  ${r.state}  round ${r.rounds}${r.agent ? `  taken by ${plain(r.agent)}` : ""}\n${r.title}\nfiles: ${queue.box(r.id)}`);
			if (r.delivery) {
				const d = JSON.parse(r.delivery);
				console.log(plain(`\nThe agent says: ${d.summary}\nNot verified: ${d.not_verified}${d.commit ? `\nCommit: ${d.commit}` : ""}`));
			}
			for (const c of (r.checks ? JSON.parse(r.checks) : []) as CheckResult[]) console.log(`\n${c.exit === 0 ? "PASS" : "FAIL"} (${c.exit})  ${c.cmd}\n${plain(c.output.trimEnd())}`);
			console.log("\nHistory");
			for (const e of queue.db.query<{ ts: number; who: string; kind: string; data: string }, [string]>("SELECT * FROM events WHERE job=? ORDER BY seq").all(r.id))
				console.log(`${new Date(e.ts).toISOString().slice(0, 19)}  ${(e.who === "agent" && agentOf(e.data) ? `agent ${agentOf(e.data)}` : e.who).padEnd(14)}  ${e.kind}  ${plain(e.data.slice(0, 200))}`);
			return;
		}
		case "diff":
			console.log(plain(await openQueue().diff(need(args[0], "the job id"))));
			return;
		case "fetch": {
			const branch = await openQueue().fetch(need(args[0], "the job id"));
			console.log(`Branch ${branch} is in your repository. Merge it when you are ready.`);
			return;
		}
		case "review": {
			const verdict = need(args[1], "accept, changes or reject");
			if (verdict !== "accept" && verdict !== "changes" && verdict !== "reject") throw new Refused("the verdict is accept, changes or reject");
			openQueue().review(need(args[0], "the job id"), verdict, need(args[2], "the reason"), flag(args, "--lesson"));
			console.log(`${args[0]}: ${verdict}`);
			return;
		}
		default:
			console.log(HELP);
			if (command && command !== "help" && command !== "--help") process.exitCode = 2;
	}
}

main(process.argv.slice(2)).catch((e) => {
	if (!(e instanceof Refused)) throw e;
	console.error(e.message);
	process.exitCode = 1;
});
