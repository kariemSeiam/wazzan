/**
 * Records the run shown on the site and in the README. The queue, the box and the checks are the real ones;
 * the agent's side is scripted here, so the mistake is the same every time.
 *
 *   bun scripts/demo.ts        writes site/demo.json
 */
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CheckResult, Queue, Refused } from "../src/queue";

const root = mkdtempSync(join(tmpdir(), "demo-"));
const here = join(import.meta.dir, "..");
const repo = join(root, "shop");
cpSync(join(here, "examples/shop"), repo, { recursive: true });
const git = Bun.spawnSync(["bash", "-c", "git init -q -b main && git config user.name Owner && git config user.email owner@example.com && git add -A && git commit -qm 'shop prices'"], { cwd: repo });
if (git.exitCode !== 0) throw new Error(git.stderr.toString());

const queue = new Queue(join(root, "home"), { autoCheck: false });
const spec = {
	title: "Ten percent off from ten pieces", project: "shop", kind: "build" as const, why: "Wholesale buyers ask for it every day",
	do: "Give 10% off a line when its quantity is 10 or more.", done_when: ["ten pieces get the discount, nine do not"],
	checks: ["python3 -m unittest -q tests.test_price"], protect: ["tests"], repo,
};
const id = queue.add(spec);
const code = (limit: string) => `def total(items):\n    return sum(price * qty * (0.9 if qty ${limit} 10 else 1) for price, qty in items)\n`;
const take = () => {
	const brief = queue.take();
	return { brief, lease: brief.match(/lease: (\w+)/)?.[1] ?? "" };
};
const write = async (lease: string, limit: string, then: string) =>
	(await queue.exec(id, lease, `cd /job/work && printf '%s' '${code(limit)}' > price.py && ${then} git rev-parse HEAD`)).output.trim().split("\n").at(-1) as string;
const commit = "echo 'ran the new price on 12 pieces' > ../evidence/run.txt && git add -A && git commit -qm 'discount from ten pieces' &&";
const hand = (lease: string, head: string, summary: string) =>
	queue.deliver({ job: id, lease, commit: head, summary, not_verified: "rounding on odd prices", evidence: ["run.txt"] });
const measured = async (says: string) => {
	const [c] = (await queue.check(id)) as [CheckResult];
	return { says, cmd: c.cmd, exit: c.exit, output: c.output.trim(), state: queue.job(id).state };
};

const first = take();
const claim = "Discount added. Everything works and all tests pass.";
let refusal = "";
await hand(first.lease, await write(first.lease, ">", ""), claim).catch((e) => {
	if (!(e instanceof Refused)) throw e;
	refusal = e.message;
});
await hand(first.lease, await write(first.lease, ">", commit), claim);
const wrong = await measured(claim);
const second = take();
const fixed = "The discount now starts at ten pieces, not eleven.";
await hand(second.lease, await write(second.lease, ">=", commit), fixed);
const right = await measured(fixed);
queue.review(id, "accept", "read the diff");

if (!refusal || wrong.exit === 0 || right.exit !== 0) throw new Error("the demo did not go the way the site tells it");
const { repo: _, ...shown } = spec;
writeFileSync(join(here, "site/demo.json"), `${JSON.stringify({ job: shown, brief: first.brief, refusal, wrong, second_brief: second.brief, right }, null, 2)}\n`);
rmSync(root, { recursive: true, force: true });
console.log("wrote site/demo.json");
