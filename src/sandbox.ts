/**
 * Every command that touches agent-written files runs here, git included: a repository the agent
 * controls can make plain `git status` execute code through its own config.
 */
import { existsSync, lstatSync, readlinkSync } from "node:fs";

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
};
export type RunResult = { exit: number | "timeout"; output: string; ms: number };

export function sandboxAvailable(): boolean {
	return Bun.which("bwrap") !== null;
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
	if (!sandboxAvailable()) throw new Error("bubblewrap (bwrap) is not installed; refusing to run agent work without it");
	const started = Date.now();
	const child = Bun.spawn(sandboxArgs(command, o), { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		child.kill("SIGKILL");
	}, o.timeoutMs ?? 120_000);
	const max = o.maxOutput ?? 32_000;
	const [out, setup] = await Promise.all([lastChars(child.stdout, max), lastChars(child.stderr, 2_000)]);
	const code = await child.exited;
	clearTimeout(timer);
	return { exit: timedOut ? "timeout" : code, output: out + setup, ms: Date.now() - started };
}
