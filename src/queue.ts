/**
 * The queue. An agent takes one job, works in that job's box, and hands it in. The owner's checks
 * run on a fresh clone of the delivered commit, and the owner has the last word.
 *
 *   <home>/jobs/<id>/box      the only directory the agent can write: work/, evidence/, REPORT.md
 *   <home>/jobs/<id>/checks   fresh clones the checks run in; the agent never sees them
 *
 * `box` is always mounted whole. Mounting a path inside it would follow a symlink the agent planted.
 */
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { type Limits, type Mount, type RunResult, run } from "./sandbox";

export type Spec = {
	title: string;
	project: string;
	kind: "build" | "study";
	why: string;
	do: string;
	done_when: string[];
	/** Commands the owner writes. They run after delivery and the brief shows them. */
	checks: string[];
	/** Build jobs: path of a local git repository. */
	repo?: string;
	base?: string;
	/** Paths a delivery may not change, for example the tests that judge it. */
	protect?: string[];
	must_not?: string[];
	min_evidence?: number;
	/** Opens the network for the agent's commands and the checks. */
	network?: boolean;
	priority?: number;
};
type Row = {
	id: string; title: string; project: string; kind: "build" | "study"; spec: string; state: string;
	base_sha: string | null; lease: string | null; lease_until: number | null; attempts: number; rounds: number;
	delivery: string | null; checks: string | null; agent: string | null;
};
/** Who is calling. `projects` is read on every call, so a change takes effect at once; undefined = every project. */
export type Agent = { name: string; projects: () => string[] | undefined };
export type Delivery = { job: string; lease: string; summary: string; not_verified: string; evidence: string[]; commit?: string };
export type CheckResult = { cmd: string } & RunResult;

/** The agent a caller is when it does not say: the server key itself, with all projects. */
const MASTER: Agent = { name: "master", projects: () => undefined };

/** A rule said no. The message is written for the caller to act on. */
export class Refused extends Error {}

const LEASE_MS = 90 * 60_000;
const MAX_ATTEMPTS = 3;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs(
  id TEXT PRIMARY KEY, title TEXT NOT NULL, project TEXT NOT NULL, kind TEXT NOT NULL, spec TEXT NOT NULL,
  state TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0, base_sha TEXT, lease TEXT, lease_until INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0, rounds INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL,
  delivery TEXT, checks TEXT);
CREATE TABLE IF NOT EXISTS events(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, job TEXT NOT NULL, who TEXT NOT NULL,
  kind TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS lessons(
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, project TEXT NOT NULL, job TEXT NOT NULL, text TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS events_keep BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'events only grow'); END;
CREATE TRIGGER IF NOT EXISTS events_stay BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'events only grow'); END;`;

const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
const bullets = (xs: string[]) => xs.map((x) => `- ${x}`);

/** Host git, only ever pointed at the owner's own repository. */
function hostGit(...args: string[]): string {
	const r = Bun.spawnSync(["git", ...args]);
	if (r.exitCode !== 0) throw new Refused(`git ${args.join(" ")}: ${r.stderr.toString().trim().slice(0, 300)}`);
	return r.stdout.toString().trim();
}

export class Queue {
	readonly db: Database;
	private checking: Promise<unknown> = Promise.resolve();
	private readonly busy = new Set<string>();

	constructor(readonly home: string, readonly options: { autoCheck?: boolean; toolchains?: string[]; checkTimeoutMs?: number; limits?: Partial<Limits> } = {}) {
		mkdirSync(join(home, "jobs"), { recursive: true, mode: 0o700 });
		this.db = new Database(join(home, "queue.db"));
		this.db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=10000;");
		this.db.exec(SCHEMA);
		// A home made before agents had names has no such column. Its jobs keep working.
		this.db.transaction(() => {
			if (!this.db.query<{ name: string }, []>("PRAGMA table_info(jobs)").all().some((c) => c.name === "agent")) this.db.exec("ALTER TABLE jobs ADD COLUMN agent TEXT");
		}).immediate();
	}

	private log(job: string, who: "owner" | "agent" | "system", kind: string, data: Record<string, unknown> = {}): void {
		this.db.query("INSERT INTO events(ts,job,who,kind,data) VALUES(?,?,?,?,?)").run(Date.now(), job, who, kind, JSON.stringify(data));
	}
	private set(id: string, fields: Record<string, string | number | null>): void {
		const keys = Object.keys(fields);
		this.db.query(`UPDATE jobs SET ${keys.map((k) => `${k}=?`).join(",")} WHERE id=?`).run(...Object.values(fields), id);
	}
	job(id: string): Row {
		const r = this.db.query<Row, [string]>("SELECT * FROM jobs WHERE id=?").get(id);
		if (!r) throw new Refused(`no such job: ${id}`);
		return r;
	}
	list(): Row[] {
		return this.db.query<Row, []>("SELECT * FROM jobs ORDER BY created DESC, rowid DESC").all();
	}
	box(id: string): string {
		return join(this.home, "jobs", id, "box");
	}

	// ── owner ──────────────────────────────────────────────────────────────────

	add(spec: Spec): string {
		for (const k of ["title", "project", "why", "do"] as const) if (!spec[k]?.trim()) throw new Refused(`the job needs "${k}"`);
		if (spec.kind !== "build" && spec.kind !== "study") throw new Refused('kind is "build" or "study"');
		if (!spec.done_when?.length) throw new Refused('the job needs "done_when": how you will know it is finished');
		if (!spec.checks?.length) throw new Refused('the job needs "checks": commands that fail when the work is wrong');
		if (spec.kind === "build" && !spec.repo) throw new Refused('a build job needs "repo"');
		const id = `j_${randomBytes(4).toString("hex")}`;
		const box = this.box(id);
		let base: string | null = null;
		mkdirSync(join(box, "evidence"), { recursive: true });
		try {
			if (spec.kind === "build") {
				const repo = resolve(spec.repo as string);
				base = hostGit("-C", repo, "rev-parse", "--verify", `${spec.base ?? "HEAD"}^{commit}`);
				const work = join(box, "work");
				hostGit("clone", "-q", "--no-hardlinks", repo, work);
				hostGit("-C", work, "checkout", "-q", "-B", `job/${id}`, base);
				hostGit("-C", work, "remote", "remove", "origin");
				for (const k of ["user.name", "user.email"]) {
					const r = Bun.spawnSync(["git", "-C", repo, "config", k]);
					hostGit("-C", work, "config", k, r.stdout.toString().trim() || (k === "user.name" ? "Queue job" : "job@localhost"));
				}
			}
		} catch (e) {
			rmSync(join(this.home, "jobs", id), { recursive: true, force: true });
			throw e;
		}
		this.db.query("INSERT INTO jobs(id,title,project,kind,spec,state,priority,base_sha,created) VALUES(?,?,?,?,?,'queued',?,?,?)")
			.run(id, spec.title, spec.project, spec.kind, JSON.stringify(spec), spec.priority ?? 0, base, Date.now());
		this.log(id, "owner", "add", { title: spec.title });
		return id;
	}

	review(id: string, verdict: "accept" | "changes" | "reject", why: string, lesson?: string): void {
		const r = this.job(id);
		if (!["checked", "stuck"].includes(r.state)) throw new Refused(`${id} is "${r.state}", there is nothing to review`);
		if (verdict === "accept" && r.state !== "checked") throw new Refused("the checks have not passed on this delivery");
		if (!why.trim()) throw new Refused("say why");
		if (verdict !== "accept" && !lesson?.trim()) throw new Refused("a return needs a lesson: the rule that would have prevented it");
		this.set(id, { state: { accept: "accepted", changes: "changes", reject: "rejected" }[verdict], attempts: 0 });
		if (lesson?.trim()) this.db.query("INSERT INTO lessons(ts,project,job,text) VALUES(?,?,?,?)").run(Date.now(), r.project, id, lesson.trim());
		this.log(id, "owner", `review.${verdict}`, { why, lesson });
	}

	/** The delivered commit against the one it started from, read inside a box. */
	async diff(id: string): Promise<string> {
		const { r, commit } = this.delivered(id);
		const max = 2_000_000;
		const out = await run(
			`git clone -q --no-hardlinks /box/work /tmp/c && git -C /tmp/c diff --no-ext-diff --no-textconv --stat --patch ${r.base_sha} ${commit}`,
			{ mounts: [{ host: this.box(id), guest: "/box" }], cwd: "/", limits: this.options.limits, maxOutput: max });
		if (out.exit !== 0) throw new Refused(`the diff could not be read: ${out.output.slice(-300)}`);
		if (out.output.length >= max) throw new Refused("the diff is over 2 MB. Accept nothing you cannot read: send it back in smaller parts.");
		return out.output;
	}

	/** Bring an accepted commit into the owner's repository as branch job/<id>. Nothing is merged. */
	async fetch(id: string): Promise<string> {
		const { r, commit } = this.delivered(id);
		if (r.state !== "accepted") throw new Refused(`${id} is "${r.state}". Only accepted work is fetched.`);
		const out = join(this.home, "jobs", id, "out");
		rmSync(out, { recursive: true, force: true });
		mkdirSync(out);
		const branch = `refs/heads/job/${id}`;
		// Host git never opens the agent's repository: a box packs the commit, and the host reads only the pack.
		const packed = await run(
			`git clone -q --no-hardlinks /box/work /tmp/c && cd /tmp/c && git checkout -q --detach ${commit} && git update-ref ${branch} ${commit} && git bundle create -q /out/job.bundle ${r.base_sha}..${branch}`,
			{ mounts: [{ host: this.box(id), guest: "/box" }, { host: out, guest: "/out", write: true }], cwd: "/", limits: this.options.limits });
		const bundle = join(out, "job.bundle");
		if (packed.exit !== 0 || !existsSync(bundle) || !lstatSync(bundle).isFile()) throw new Refused(`the commit could not be packed: ${packed.output.slice(-300)}`);
		const repo = resolve((JSON.parse(r.spec) as Spec).repo as string);
		hostGit("-C", repo, "-c", "fetch.fsckObjects=true", "fetch", "-q", "--no-tags", bundle, `${branch}:${branch}`);
		const got = hostGit("-C", repo, "rev-parse", branch);
		if (got !== commit) throw new Refused(`the branch holds ${got}, not the accepted ${commit}`);
		rmSync(out, { recursive: true, force: true });
		this.log(id, "owner", "fetch", { commit });
		return `job/${id}`;
	}

	private delivered(id: string): { r: Row; commit: string } {
		const r = this.job(id);
		const commit = r.delivery ? (JSON.parse(r.delivery) as Delivery).commit : undefined;
		if (r.kind !== "build" || !commit) throw new Refused(`${id} has no delivered commit`);
		return { r, commit };
	}

	// ── agent ──────────────────────────────────────────────────────────────────

	take(agent: Agent = MASTER): string {
		const mine = agent.projects();
		const id = this.db.transaction(() => {
			const now = Date.now();
			for (const r of this.db.query<Row, [number]>("SELECT * FROM jobs WHERE state='claimed' AND lease_until<?").all(now)) {
				const state = r.attempts >= MAX_ATTEMPTS ? "stuck" : "queued";
				this.set(r.id, { state, lease: null, lease_until: null });
				this.log(r.id, "system", "lease.expired", { attempts: r.attempts, state });
			}
			if (mine && mine.length === 0) return null;
			const only = mine ? ` AND project IN(${mine.map(() => "?").join(",")})` : "";
			const next = this.db.query<Row, string[]>(
				`SELECT * FROM jobs WHERE state IN('changes','queued')${only} ORDER BY state='changes' DESC, priority DESC, created, rowid LIMIT 1`).get(...(mine ?? []));
			if (!next) return null;
			this.set(next.id, { state: "claimed", lease: randomBytes(8).toString("hex"), lease_until: now + LEASE_MS, attempts: next.attempts + 1, agent: agent.name });
			this.log(next.id, "agent", "take", { attempt: next.attempts + 1, agent: agent.name });
			return next.id;
		}).immediate();
		return id ? this.brief(id) : "EMPTY. No job is waiting. Stop here; do not invent work.";
	}

	private brief(id: string): string {
		const r = this.job(id);
		const s = JSON.parse(r.spec) as Spec;
		const out = [`JOB ${id}: ${s.title}`, `lease: ${r.lease}`, "", "WHY", s.why, "", "DO", s.do, "", "DONE WHEN", ...bullets(s.done_when)];
		if (s.must_not?.length) out.push("", "MUST NOT", ...bullets(s.must_not));
		out.push("", "CHECKS THAT RUN AFTER YOU DELIVER", ...bullets(s.checks));
		if (s.protect?.length) out.push("", "DO NOT CHANGE THESE PATHS", ...bullets(s.protect));
		const back = this.db.query<{ data: string }, [string]>(
			"SELECT data FROM events WHERE job=? AND kind IN('review.changes','checks.failed') ORDER BY seq DESC LIMIT 1").get(id);
		if (back) out.push("", "IT CAME BACK BECAUSE", String(JSON.parse(back.data).why).slice(0, 4000));
		const notes = this.db.query<{ data: string }, [string]>("SELECT data FROM events WHERE job=? AND kind='note' ORDER BY seq DESC LIMIT 5").all(id);
		if (notes.length) out.push("", "NOTES FROM EARLIER RUNS", ...bullets(notes.reverse().map((n) => JSON.parse(n.data).note)));
		const lessons = this.db.query<{ text: string }, [string]>("SELECT text FROM lessons WHERE project=? ORDER BY id DESC LIMIT 8").all(r.project);
		if (lessons.length) out.push("", "LESSONS FROM EARLIER REVIEWS", ...bullets(lessons.reverse().map((l) => l.text)));
		out.push("", "HOW TO WORK",
			"- Your commands run in a box. /job is the only place that keeps files" + (s.network ? "." : ", and there is no network."),
			s.kind === "build" ? "- The code is in /job/work on its own branch. Commit there." : "- Write the answer in /job/REPORT.md, each claim with its source.",
			"- Put proof files (test output, screenshots) in /job/evidence.",
			"- The lease lasts 90 minutes and every command or note renews it.",
			"- Finish with deliver. It answers with what is missing, or accepts the work for checks.");
		return out.join("\n");
	}

	private held(job: string, lease: string, agent: Agent): Row {
		const r = this.job(job);
		const mine = agent.projects();
		if (mine && !mine.includes(r.project)) throw new Refused(`${job} is in a project this agent no longer has. Stop here.`);
		if (r.state !== "claimed") throw new Refused(`${job} is "${r.state}", nobody holds it. Take a job first.`);
		if (r.lease !== lease || r.agent !== agent.name) throw new Refused("this lease is not the current one: another run holds the job. Stop here.");
		this.set(job, { lease_until: Date.now() + LEASE_MS });
		return r;
	}

	private inBox(r: Row, command: string, timeoutMs?: number): Promise<RunResult> {
		const s = JSON.parse(r.spec) as Spec;
		return run(command, {
			mounts: [{ host: this.box(r.id), guest: "/job", write: true }],
			cwd: "/job", network: s.network, toolchains: this.options.toolchains, limits: this.options.limits, timeoutMs,
		});
	}

	/** The limits are per command, so a job runs one at a time. It also keeps the box still during a delivery. */
	private async alone<T>(job: string, work: () => Promise<T>): Promise<T> {
		if (this.busy.has(job)) throw new Refused("a command is still running in this job. Wait for it, then try again.");
		this.busy.add(job);
		try {
			return await work();
		} finally {
			this.busy.delete(job);
		}
	}

	async exec(job: string, lease: string, command: string, timeoutS = 120, agent: Agent = MASTER): Promise<RunResult> {
		const r = this.held(job, lease, agent);
		const result = await this.alone(job, () => this.inBox(r, command, Math.min(Math.max(timeoutS, 1), 600) * 1000));
		this.log(job, "agent", "exec", { command: command.slice(0, 500), exit: result.exit, agent: agent.name });
		return result;
	}

	note(job: string, lease: string, note: string, agent: Agent = MASTER): void {
		this.held(job, lease, agent);
		if (!note.trim()) throw new Refused("the note is empty");
		this.log(job, "agent", "note", { note: note.trim().slice(0, 1000), agent: agent.name });
	}

	deliver(d: Delivery, agent: Agent = MASTER): Promise<string> {
		return this.alone(d.job, () => this.handIn(d, agent));
	}

	private async handIn(d: Delivery, agent: Agent): Promise<string> {
		const r = this.held(d.job, d.lease, agent);
		const missing = await this.inspect(r, d);
		if (missing.length) {
			this.log(r.id, "agent", "deliver.refused", { missing, agent: agent.name });
			throw new Refused(`NOT ACCEPTED YET. Fix these and deliver again:\n${bullets(missing).join("\n")}`);
		}
		this.held(d.job, d.lease, agent); // the inspection took time; the lease may have moved
		const { lease: _, ...kept } = d;
		this.set(r.id, { state: "delivered", lease: null, lease_until: null, rounds: r.rounds + 1, delivery: JSON.stringify(kept), checks: null });
		this.log(r.id, "agent", "deliver", { ...kept, agent: agent.name });
		if (this.options.autoCheck !== false) this.check(r.id).catch((e) => this.log(r.id, "system", "checks.error", { error: String(e).slice(0, 500) }));
		return `DELIVERED ${r.id}. The checks run now, then the owner reviews. If it comes back, take will return it with the reason.`;
	}

	/** A regular file inside the box, never a link out of it. */
	private boxFile(id: string, relative: string): string | null {
		const root = realpathSync(this.box(id));
		const path = join(root, relative);
		if (!existsSync(path)) return null;
		const real = realpathSync(path);
		return real.startsWith(root + sep) && statSync(real).isFile() && statSync(real).size > 0 ? real : null;
	}

	private async inspect(r: Row, d: Delivery): Promise<string[]> {
		const s = JSON.parse(r.spec) as Spec;
		const bad: string[] = [];
		if (d.summary.trim().length < 30) bad.push("summary: say what changed or what you found, in 30 characters or more");
		if (d.not_verified.trim().length < 10) bad.push("not_verified: name what you did not check, or why nothing is left");
		const need = s.min_evidence ?? 1;
		if (d.evidence.length < need) bad.push(`evidence: ${need} file(s) needed in /job/evidence`);
		for (const f of d.evidence) if (!this.boxFile(r.id, join("evidence", f))) bad.push(`evidence: "${f}" is not a non-empty file in /job/evidence`);
		if (r.kind === "study") {
			const report = this.boxFile(r.id, "REPORT.md");
			if (!report || readFileSync(report, "utf8").trim().length < 200) bad.push("/job/REPORT.md is missing or too thin");
			return bad;
		}
		if (!/^[0-9a-f]{40}$/.test(d.commit ?? "")) return [...bad, "commit: give the full 40 character id of your last commit"];
		// Read the history from a fresh clone, so nothing in the agent's git config takes part.
		const paths = (s.protect ?? []).map(quote).join(" ");
		const look = await this.inBox(r, [
			"test -z \"$(git -C work status --porcelain)\" || echo DIRTY",
			"git clone -q --no-hardlinks work /tmp/c && cd /tmp/c || { echo NOCLONE; exit 0; }",
			`test "$(git rev-parse HEAD)" = ${d.commit} || echo "HEAD $(git rev-parse HEAD)"`,
			`git merge-base --is-ancestor ${r.base_sha} HEAD || echo NOBASE`,
			`test "$(git rev-parse HEAD)" != ${r.base_sha} || echo NOCOMMIT`,
			paths ? `git diff --name-only ${r.base_sha} HEAD -- ${paths} | sed 's/^/PROTECTED /'` : "true",
			"echo LOOKED",
		].join("\n"));
		const lines = look.output.split("\n");
		if (!lines.includes("LOOKED") && !lines.includes("NOCLONE")) bad.push(`the repository in /job/work could not be read: ${look.output.slice(-200)}`);
		if (lines.includes("NOCLONE")) bad.push("/job/work is not a git repository that can be cloned");
		if (lines.includes("DIRTY")) bad.push("the work tree is not clean: commit or remove what is left");
		if (lines.includes("NOBASE")) bad.push("the branch no longer contains the commit it started from");
		if (lines.includes("NOCOMMIT")) bad.push("no commit was added");
		for (const l of lines) {
			if (l.startsWith("HEAD ")) bad.push(`commit: the last commit in /job/work is ${l.slice(5)}`);
			if (l.startsWith("PROTECTED ")) bad.push(`"${l.slice(10)}" is protected and was changed`);
		}
		return bad;
	}

	// ── checks ─────────────────────────────────────────────────────────────────

	/** One delivery at a time: a small host must not run two test suites together. */
	check(id: string): Promise<CheckResult[]> {
		const mine = this.checking.then(() => this.runChecks(id));
		this.checking = mine.catch(() => {});
		return mine;
	}

	private async runChecks(id: string): Promise<CheckResult[]> {
		const r = this.job(id);
		if (r.state !== "delivered") throw new Refused(`${id} is "${r.state}", there is nothing to check`);
		const s = JSON.parse(r.spec) as Spec;
		const fresh = join(this.home, "jobs", id, "checks", String(r.rounds));
		rmSync(fresh, { recursive: true, force: true });
		mkdirSync(fresh, { recursive: true });
		const box: Mount = { host: this.box(id), guest: "/box" };
		const mounts: Mount[] = [box, { host: fresh, guest: "/job", write: true }];
		const commit = (JSON.parse(r.delivery as string) as Delivery).commit;
		const setup = await run(
			r.kind === "build"
				? `git clone -q --no-hardlinks /box/work /job/work && git -C /job/work checkout -q --detach ${commit}`
				: "mkdir /job/work && cp /box/REPORT.md /job/work/ && cp -r /box/evidence /job/work/",
			{ mounts, cwd: "/job", limits: this.options.limits });
		const results: CheckResult[] = [];
		if (setup.exit !== 0) results.push({ cmd: "prepare a clean copy of the delivery", ...setup });
		else for (const cmd of s.checks) {
			const done = await run(cmd, {
				mounts: [mounts[1] as Mount], cwd: "/job/work", network: s.network, toolchains: this.options.toolchains, limits: this.options.limits,
				timeoutMs: this.options.checkTimeoutMs ?? 900_000, maxOutput: 4_000,
			});
			results.push({ cmd, ...done });
		}
		const failed = results.filter((x) => x.exit !== 0);
		this.set(id, { checks: JSON.stringify(results), state: failed.length ? "changes" : "checked", attempts: 0 });
		if (failed.length) this.log(id, "system", "checks.failed", { why: failed.map((x) => `$ ${x.cmd}\nexit ${x.exit}\n${x.output}`).join("\n") });
		else this.log(id, "system", "checks.passed", { count: results.length });
		return results;
	}

	/** After a restart: deliveries whose checks never finished run again. */
	resume(): Promise<CheckResult[]>[] {
		return this.list().filter((r) => r.state === "delivered").map((r) => this.check(r.id));
	}
}
