/**
 * Every command that touches agent-written files runs here, git included: a repository the agent
 * controls can make plain `git status` execute code through its own config.
 */
import { existsSync, lstatSync, readlinkSync, statfsSync } from "node:fs";

export type Mount = { host: string; guest: string; write?: boolean };
export type RunOptions = {
	mounts: Mount[];
	cwd: string;
	timeoutMs?: number;
	/** Off by default. */
	network?: boolean;
	/** Host directories with extra toolchains: mounted read-only, their `bin` added to PATH. */
	toolchains?: string[];
	maxOutput?: number;
	limits?: Partial<Limits>;
};
/** Memory includes /tmp. The disk floor is the free space the host keeps: under it the command is killed. */
export type Limits = { memoryMb: number; processes: number; diskFloorMb: number };
export const LIMITS: Limits = { memoryMb: 2048, processes: 512, diskFloorMb: 2048 };
export type RunResult = { exit: number | "timeout" | "killed"; output: string; ms: number };

let probed: string | null | undefined;

/** Why the box cannot run here, or null. It runs a real command, because a present binary can still be blocked. */
export function sandboxProblem(): string | null {
	if (probed !== undefined) return probed;
	const missing = ["bwrap", "systemd-run"].filter((x) => !Bun.which(x));
	if (missing.length) return (probed = `${missing.join(" and ")} not found. Agent work does not run without a box and its limits.`);
	const r = Bun.spawnSync([...limitArgs(LIMITS), ...sandboxArgs("true", { mounts: [], cwd: "/" })], { stdin: "ignore" });
	return (probed = r.exitCode === 0 ? null : `the box does not start on this machine: ${(r.stderr.toString() + r.stdout.toString()).trim().slice(0, 400)}`);
}

/** A cgroup around the whole box, so the limits hold for everything the command starts. */
function limitArgs(l: Limits): string[] {
	return ["systemd-run", ...(process.getuid?.() === 0 ? [] : ["--user"]), "--scope", "--quiet", "--collect",
		"-p", `MemoryMax=${l.memoryMb}M`, "-p", "MemorySwapMax=0", "-p", `TasksMax=${l.processes}`, "-p", "CPUWeight=20", "--"];
}

function freeMb(path: string): number {
	const s = statfsSync(path);
	return (s.bavail * s.bsize) / 1024 / 1024;
}

export function sandboxArgs(command: string, o: RunOptions): string[] {
	const a = ["bwrap", "--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL", "--clearenv"];
	if (o.network) a.push("--share-net");
	a.push("--ro-bind", "/usr", "/usr");
	for (const p of ["/bin", "/sbin", "/lib", "/lib64"]) {
		if (!existsSync(p)) continue;
		if (lstatSync(p).isSymbolicLink()) a.push("--symlink", readlinkSync(p), p);
		else a.push("--ro-bind", p, p);
	}
	for (const p of ["/etc/alternatives", "/etc/ssl", "/etc/pki", "/etc/ld.so.cache"]) a.push("--ro-bind-try", p, p);
	if (o.network) a.push("--ro-bind-try", "/etc/resolv.conf", "/etc/resolv.conf");
	a.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp");
	const path = ["/usr/local/bin", "/usr/bin", "/bin"];
	for (const t of o.toolchains ?? []) {
		a.push("--ro-bind", t, t);
		path.unshift(`${t}/bin`);
	}
	for (const m of o.mounts) a.push(m.write ? "--bind" : "--ro-bind", m.host, m.guest);
	a.push("--setenv", "PATH", path.join(":"), "--setenv", "HOME", "/tmp", "--setenv", "LANG", "C.UTF-8");
	a.push("--chdir", o.cwd, "bash", "-c", `exec 2>&1\n${command}`);
	return a;
}

async function lastChars(stream: ReadableStream<Uint8Array>, max: number): Promise<string> {
	const decoder = new TextDecoder();
	let kept = "";
	for await (const chunk of stream) {
		kept += decoder.decode(chunk, { stream: true });
		if (kept.length > max * 2) kept = kept.slice(-max);
	}
	return kept.slice(-max);
}

export async function run(command: string, o: RunOptions): Promise<RunResult> {
	const problem = sandboxProblem();
	if (problem) throw new Error(problem);
	const limits = { ...LIMITS, ...o.limits };
	const writable = o.mounts.filter((m) => m.write).map((m) => m.host);
	const full = () => writable.some((p) => freeMb(p) < limits.diskFloorMb);
	if (full()) return { exit: "killed", output: `[not started: the host has less than ${limits.diskFloorMb} MB of free disk]`, ms: 0 };
	const started = Date.now();
	const child = Bun.spawn([...limitArgs(limits), ...sandboxArgs(command, o)], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		child.kill("SIGKILL");
	}, o.timeoutMs ?? 120_000);
	let diskStop = false;
	const disk = setInterval(() => {
		if (diskStop || !full()) return;
		diskStop = true;
		child.kill("SIGKILL");
	}, 250);
	const max = o.maxOutput ?? 32_000;
	const [out, setup] = await Promise.all([lastChars(child.stdout, max), lastChars(child.stderr, 2_000)]);
	const code = await child.exited;
	clearTimeout(timer);
	clearInterval(disk);
	const ms = Date.now() - started;
	if (diskStop) return { exit: "killed", output: `${out}\n[killed: the host has less than ${limits.diskFloorMb} MB of free disk]`, ms };
	if (timedOut) return { exit: "timeout", output: out + setup, ms };
	const note = code === 137 || code === 143 ? `\n[killed by a signal. The box has ${limits.memoryMb} MB of memory, /tmp included]` : "";
	return { exit: code, output: out + setup + note, ms };
}
