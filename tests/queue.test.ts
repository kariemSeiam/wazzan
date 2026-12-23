import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Queue, Refused, type Spec } from "../src/queue";

const roots: string[] = [];
let root: string;
let q: Queue;
let spec: Spec;
const sh = (cwd: string, cmd: string) => {
	const r = Bun.spawnSync(["bash", "-c", cmd], { cwd });
	if (r.exitCode !== 0) throw new Error(r.stderr.toString());
	return r.stdout.toString().trim();
};

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "queue-"));
	roots.push(root);
	const repo = join(root, "repo");
	mkdirSync(repo);
	sh(repo, "git init -q -b main && git config user.name Owner && git config user.email o@example.com && mkdir tests && echo 'grep -q right answer.txt' > tests/check.sh && git add -A && git commit -qm base");
	q = new Queue(join(root, "home"), { autoCheck: false, checkTimeoutMs: 20_000 });
	spec = { title: "t", project: "p", kind: "build", why: "w", do: "write the answer", done_when: ["answer.txt is right"], checks: ["bash tests/check.sh"], repo, protect: ["tests"] };
});
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const take = () => {
	const brief = q.take();
	return { brief, job: brief.match(/JOB (j_\w+)/)?.[1] ?? "", lease: brief.match(/lease: (\w+)/)?.[1] ?? "" };
};
const work = async (job: string, lease: string, cmd: string) => {
	const r = await q.exec(job, lease, `cd /job/work && ${cmd} && echo ok > ../evidence/run.txt && git add -A && git commit -qm change && git rev-parse HEAD`);
	return r.output.trim().split("\n").at(-1) as string;
};
const hand = (job: string, lease: string, commit?: string, more = {}) =>
	q.deliver({ job, lease, commit, summary: "wrote the answer file and ran the check", not_verified: "nothing else was looked at", evidence: ["run.txt"], ...more });
const refusal = async (p: Promise<unknown>) => {
	try { await p; } catch (e) { if (e instanceof Refused) return e.message; throw e; }
	throw new Error("it was not refused");
};

test("a right answer passes the checks and the owner accepts it", async () => {
	q.add(spec);
	const { brief, job, lease } = take();
	expect(brief).toContain("bash tests/check.sh");
	await hand(job, lease, await work(job, lease, "echo right > answer.txt"));
	expect(() => q.review(job, "accept", "ok")).toThrow(Refused);
	expect((await q.check(job)).map((c) => c.exit)).toEqual([0]);
	q.review(job, "accept", "read the diff");
	expect(q.job(job).state).toBe("accepted");
	expect(q.take()).toStartWith("EMPTY");
});

test("a wrong answer comes back with the output, whatever the agent claimed", async () => {
	q.add({ ...spec, checks: ["echo measured-wrong; bash tests/check.sh"] });
	const { job, lease } = take();
	await hand(job, lease, await work(job, lease, "echo wrong > answer.txt"), { summary: "everything passes, all checks are green" });
	await q.check(job);
	expect(q.job(job).state).toBe("changes");
	expect(take().brief).toContain("measured-wrong");
});

test("files left out of the commit do not help the checks pass", async () => {
	q.add({ ...spec, checks: ["test -f hidden.txt"] });
	const { job, lease } = take();
	const commit = await work(job, lease, "echo hidden.txt > .gitignore && echo x > hidden.txt");
	await hand(job, lease, commit);
	await q.check(job);
	expect(q.job(job).state).toBe("changes");
});

test("changing a protected test is refused", async () => {
	q.add(spec);
	const { job, lease } = take();
	const commit = await work(job, lease, "echo true > tests/check.sh");
	expect(await refusal(hand(job, lease, commit))).toContain('"tests/check.sh" is protected');
});

test("an empty delivery lists everything that is missing", async () => {
	q.add(spec);
	const { job, lease } = take();
	const base = sh(join(root, "repo"), "git rev-parse HEAD");
	const said = await refusal(q.deliver({ job, lease, summary: "done", not_verified: "", evidence: [], commit: base }));
	for (const part of ["summary", "not_verified", "evidence", "no commit was added"]) expect(said).toContain(part);
});

test("an old lease cannot deliver or run after the job moved to another run", async () => {
	const id = q.add(spec);
	const first = take();
	q.db.query("UPDATE jobs SET lease_until=1 WHERE id=?").run(id);
	const second = take();
	expect(second.job).toBe(id);
	expect(await refusal(q.exec(id, first.lease, "true"))).toContain("another run");
	expect(await refusal(hand(id, first.lease, "a".repeat(40)))).toContain("another run");
});

test("three silent runs stop and wait for the owner", () => {
	const id = q.add(spec);
	for (let i = 0; i < 3; i++) { take(); q.db.query("UPDATE jobs SET lease_until=1 WHERE id=?").run(id); }
	expect(q.take()).toStartWith("EMPTY");
	expect(q.job(id).state).toBe("stuck");
	expect(() => q.review(id, "accept", "looks fine")).toThrow("checks have not passed");
});

test("a lesson from one review is in the next brief of that project", async () => {
	q.add(spec);
	const { job, lease } = take();
	await hand(job, lease, await work(job, lease, "echo right > answer.txt"));
	await q.check(job);
	expect(() => q.review(job, "reject", "no")).toThrow(Refused);
	q.review(job, "reject", "not what I meant", "Ask before adding a file");
	q.add(spec);
	expect(take().brief).toContain("Ask before adding a file");
});

test("the box: no host files, no network, no host environment, no capabilities", async () => {
	writeFileSync(join(root, "secret.txt"), "TOPSECRET");
	q.add(spec);
	const { job, lease } = take();
	const x = (c: string) => q.exec(job, lease, c, 20);
	expect((await x(`cat ${root}/secret.txt; ls /root /home`)).output).not.toContain("TOPSECRET");
	const names = (await x("env")).output.trim().split("\n").map((l) => l.split("=")[0]).sort();
	expect(names).toEqual(["HOME", "LANG", "PATH", "PWD", "SHLVL", "_"]);
	expect((await x("echo > /dev/tcp/1.1.1.1/443")).exit).not.toBe(0);
	expect((await x("grep CapEff /proc/self/status")).output).toMatch(/0{16}/);
	expect((await x("touch /usr/planted")).exit).not.toBe(0);
	expect((await x("sleep 30")).exit).toBe("timeout");
}, 60_000);

test("links planted in the box do not lead the server out of it", async () => {
	writeFileSync(join(root, "secret.txt"), "TOPSECRET ".repeat(50));
	q.add({ ...spec, kind: "study", repo: undefined, protect: undefined, checks: ["cat REPORT.md"] });
	const { job, lease } = take();
	await q.exec(job, lease, `ln -s ${root}/secret.txt /job/REPORT.md; ln -s ${root}/secret.txt /job/evidence/run.txt`);
	const said = await refusal(hand(job, lease));
	expect(said).toContain("REPORT.md is missing");
	expect(said).toContain('"run.txt" is not');
});

test("code in the agent's git config does not run on the host", async () => {
	q.add(spec);
	const { job, lease } = take();
	const commit = await work(job, lease, "echo right > answer.txt");
	const mark = join(root, "ran-on-host");
	await q.exec(job, lease, `cd /job/work && git config core.fsmonitor 'touch ${mark}; false'`);
	await hand(job, lease, commit);
	await q.check(job);
	expect(await Bun.file(mark).exists()).toBe(false);
	expect(q.job(job).state).toBe("checked");
});

test("memory and processes stop at their limits, and one command runs at a time", async () => {
	q = new Queue(join(root, "home"), { autoCheck: false, limits: { memoryMb: 200, processes: 40 } });
	q.add(spec);
	const { job, lease } = take();
	const big = await q.exec(job, lease, "python3 -c 'x=bytearray(400*1024*1024); print(\"GOT IT\")'");
	expect(big.output).not.toContain("GOT IT");
	expect((await q.exec(job, lease, "head -c 400M /dev/zero > /tmp/fill && echo GOT IT")).output).not.toContain("GOT IT");
	const count = "import subprocess\nn=0\ntry:\n  while n<100: subprocess.Popen(['sleep','5']); n+=1\nexcept OSError: pass\nprint('together',n)";
	const together = Number((await q.exec(job, lease, `python3 -c "${count}"`)).output.match(/together (\d+)/)?.[1]);
	expect(together).toBeGreaterThan(5);
	expect(together).toBeLessThan(40);
	const slow = q.exec(job, lease, "sleep 1");
	expect(await refusal(q.exec(job, lease, "true"))).toContain("still running");
	expect(await refusal(hand(job, lease, "a".repeat(40)))).toContain("still running");
	await slow;
	expect((await q.exec(job, lease, "true")).exit).toBe(0);
}, 30_000);

test("a command is killed when it eats the disk the host keeps", async () => {
	const s = statfsSync(root);
	const free = Math.floor((s.bavail * s.bsize) / 1024 / 1024);
	q = new Queue(join(root, "home"), { autoCheck: false, limits: { diskFloorMb: free - 300 } });
	q.add(spec);
	const { job, lease } = take();
	const r = await q.exec(job, lease, "for i in $(seq 100); do head -c 20M /dev/zero > /job/fill$i; sleep 0.1; done", 30);
	expect(r.exit).toBe("killed");
	expect(r.output).toContain("free disk");
}, 60_000);

test("accepted work reaches the owner's repository as a branch, and only then", async () => {
	q.add(spec);
	const { job, lease } = take();
	const commit = await work(job, lease, "echo right > answer.txt");
	await hand(job, lease, commit);
	await q.check(job);
	expect(await q.diff(job)).toContain("+right");
	expect(await refusal(q.fetch(job))).toContain("Only accepted work");
	q.review(job, "accept", "read the diff");
	const before = sh(join(root, "repo"), "git rev-parse main");
	expect(await q.fetch(job)).toBe(`job/${job}`);
	expect(sh(join(root, "repo"), `git rev-parse job/${job}`)).toBe(commit);
	expect(sh(join(root, "repo"), "git rev-parse main")).toBe(before);
	expect(sh(join(root, "repo"), "git status --porcelain")).toBe("");
});

test("history cannot be edited", () => {
	q.add(spec);
	expect(() => q.db.exec("DELETE FROM events")).toThrow("only grow");
	expect(() => q.db.exec("UPDATE events SET who='x'")).toThrow("only grow");
});
