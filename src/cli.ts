#!/usr/bin/env bun
/** The owner's side: queue work, serve it to agents, review what comes back. */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { generateAccessCode, hashCode } from "./mcp/oauth";
import { serveMcp } from "./mcp/serve";
import { type CheckResult, Queue, Refused, type Spec } from "./queue";
import { sandboxAvailable } from "./sandbox";
import { INSTRUCTIONS, makeTools } from "./tools";

const HELP = `wazzan: agents take the work, your machine checks it

  wazzan init                          create the home directory and its key
  wazzan connect <name>                print an access code for one agent (shown once)
  wazzan serve [--url <public https>]  serve the queue on 127.0.0.1 (--port, default 3737)
  wazzan add <job.json>                queue a job
  wazzan list
  wazzan show <id>                     the delivery, the check results and the history
  wazzan review <id> accept|changes|reject "<why>" [--lesson "<rule>"]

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
	return new Queue(home, { toolchains: (process.env.WAZZAN_TOOLCHAINS ?? "").split(":").filter(Boolean) });
}

async function main([command, ...args]: string[]): Promise<void> {
	switch (command) {
		case "init": {
			mkdirSync(home, { recursive: true, mode: 0o700 });
			if (existsSync(keyFile)) throw new Refused(`${home} already has a queue`);
			writeFileSync(keyFile, randomBytes(32).toString("hex"), { mode: 0o600 });
			writeFileSync(accessFile, '{"profiles":{}}\n', { mode: 0o600 });
			console.log(`Created ${home}`);
			if (!sandboxAvailable()) console.log("bubblewrap (bwrap) is missing. Install it before you serve: agent work does not run without it.");
			return;
		}
		case "connect": {
			openQueue();
			const name = need(args[0], "a name for the agent");
			if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name)) throw new Refused("the name is lowercase letters, digits, - and _");
			const access = JSON.parse(readFileSync(accessFile, "utf8")) as { profiles: Record<string, { hash: string }> };
			const code = generateAccessCode();
			access.profiles[name] = { hash: hashCode(code) };
			writeFileSync(accessFile, `${JSON.stringify(access, null, 2)}\n`, { mode: 0o600 });
			console.log(`Access code for ${name} (shown once): ${code}`);
			return;
		}
		case "serve": {
			if (!sandboxAvailable()) throw new Refused("bubblewrap (bwrap) is not installed; agent work does not run without it");
			const queue = openQueue();
			const port = Number(flag(args, "--port") ?? 3737);
			process.env.MCP_API_KEY = readFileSync(keyFile, "utf8").trim();
			process.env.MCP_ACCESS_FILE = accessFile;
			process.env.MCP_ISSUER = flag(args, "--url") ?? `http://127.0.0.1:${port}`;
			for (const c of queue.resume()) c.catch((e) => process.stderr.write(`[queue] ${e}\n`));
			await serveMcp({
				name: "wazzan", version: "0.0.0", instructions: INSTRUCTIONS, tools: makeTools(queue),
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
			console.log(`${r.id}  ${r.state}  round ${r.rounds}\n${r.title}\nfiles: ${queue.box(r.id)}`);
			if (r.delivery) {
				const d = JSON.parse(r.delivery);
				console.log(`\nThe agent says: ${d.summary}\nNot verified: ${d.not_verified}${d.commit ? `\nCommit: ${d.commit}` : ""}`);
			}
			for (const c of (r.checks ? JSON.parse(r.checks) : []) as CheckResult[]) console.log(`\n${c.exit === 0 ? "PASS" : "FAIL"} (${c.exit})  ${c.cmd}\n${c.output.trimEnd()}`);
			console.log("\nHistory");
			for (const e of queue.db.query<{ ts: number; who: string; kind: string; data: string }, [string]>("SELECT * FROM events WHERE job=? ORDER BY seq").all(r.id))
				console.log(`${new Date(e.ts).toISOString().slice(0, 19)}  ${e.who.padEnd(6)}  ${e.kind}  ${e.data.slice(0, 200)}`);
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
