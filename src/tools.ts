/** What the agent sees: four tools, and nothing outside its box. */
import { z } from "zod";
import { defineTool, type ToolDef } from "./mcp/define-tool";
import { type McpTextContent, text } from "./mcp/helpers";
import { type Principal, profiles } from "./mcp/oauth";
import { type Agent, type Queue, Refused } from "./queue";

export const INSTRUCTIONS = [
	"This server is a work queue on the owner's machine.",
	"Call take to get one complete job, run to work inside its box, note to record progress, and deliver to hand it in.",
	"Take a job when the user or one of their routines asks for the queue. On EMPTY, stop.",
	"The owner's checks run on a clean copy of what you deliver, so report what you measured, including what failed.",
].join("\n");

const answer = async (work: () => Promise<string> | string): Promise<McpTextContent> => {
	try {
		return text(await work());
	} catch (e) {
		if (e instanceof Refused) return { ...text(`REFUSED: ${e.message}`), isError: true };
		process.stderr.write(`[queue] ${e instanceof Error ? e.stack : e}\n`);
		return { ...text("ERROR: the server failed on this call. The job is still yours; try once more."), isError: true };
	}
};

/** Who a caller is. Read again on every call; a name missing from the access file gets no project at all. */
export function agentFor(principal: Principal): Agent {
	if (principal.kind === "master") return { name: "master", projects: () => undefined };
	const label = principal.label;
	return {
		name: label,
		projects: () => {
			const profile = profiles.get(label);
			return profile ? profile.projects : [];
		},
	};
}

const hold = { job: z.string().describe("job id from take"), lease: z.string().describe("lease from take") };

export function makeTools(queue: Queue, agent: Agent): ToolDef<any>[] {
	return [
		defineTool({
			name: "take",
			description: "Take the next job. Returns one complete brief with a lease, or EMPTY. On EMPTY, stop.",
			mutation: true,
			handler: () => answer(() => queue.take(agent)),
		}),
		defineTool({
			name: "run",
			description:
				"Run a bash command in the job's box on the owner's machine. Files stay only under /job. " +
				"Each call is a new shell, so nothing keeps running after it returns. The reply is the exit code and the end of the output.",
			schema: { ...hold, command: z.string(), timeout_s: z.number().int().min(1).max(600).optional().describe("default 120") },
			mutation: true,
			handler: (a) => answer(async () => {
				const r = await queue.exec(a.job, a.lease, a.command, a.timeout_s, agent);
				return `exit ${r.exit} in ${r.ms} ms\n${r.output}`;
			}),
		}),
		defineTool({
			name: "note",
			description: "Record what is finished and what is next. If this run stops, the next one starts from your notes.",
			schema: { ...hold, note: z.string() },
			mutation: true,
			handler: (a) => answer(() => {
				queue.note(a.job, a.lease, a.note, agent);
				return "Noted.";
			}),
		}),
		defineTool({
			name: "deliver",
			description: "Hand in the job. The server inspects it and answers with the list of what is missing, or accepts it for the owner's checks.",
			schema: {
				...hold,
				summary: z.string().describe("what changed or what you found"),
				not_verified: z.string().describe("what you did not check, plainly"),
				evidence: z.array(z.string()).describe("file names inside /job/evidence"),
				commit: z.string().optional().describe("build jobs: the full id of the last commit in /job/work"),
			},
			mutation: true,
			handler: (a) => answer(() => queue.deliver(a, agent)),
		}),
	];
}
