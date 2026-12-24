# Wazzan

**Agents take the work. Your machine checks it.**

[Site](https://wazzan.kariem.dev) · [الدليل بالعربي](https://wazzan.kariem.dev/ar/guide/)

Give a job to an agent that lives in the cloud. It works inside a sealed box on your machine, and your own checks decide whether the work passes.

> [!NOTE]
> Early software, Linux only. Claude Code finished a real job through it: names and projects for agents in this repository. The first delivery passed the checks, came back from review, and was fixed. No agent in the cloud has done it yet.

## The problem

You ask an agent for a change. It answers "everything works and all tests pass". That is a sentence, and you still have to find out if it is true.

This is a recorded run of `examples/shop`, a 10% discount from ten pieces. The agent's side is scripted (`scripts/demo.ts`). The box, the check and the output are real:

```text
The agent says: Discount added. Everything works and all tests pass.

FAIL (1)  python3 -m unittest -q tests.test_price
FAIL: test_ten_percent_off_from_ten_pieces
AssertionError: 200 != 180
```

The job went back with that output in its brief. The second delivery passed, and only then could the owner accept it.

## How it works

1. **You write a job.** What to do, how you will know it is finished, and the commands that check it.
2. **An agent takes it** over MCP. It gets one brief and a lease, so two runs cannot overwrite each other.
3. **It works in a box** with [bubblewrap](https://github.com/containers/bubblewrap). It sees the job's own copy of your repository, not your home directory, and it has no network unless you open it.
4. **It delivers.** Uncommitted files, missing evidence or a change to a protected path are refused with a list of what to fix.
5. **Your checks run** in a second box, on a fresh clone of the delivered commit.
6. **You review.** Read the diff, then accept it or send it back. A return needs a lesson, and the next brief for that project carries it.
7. **You fetch it.** Accepted work lands in your repository as the branch `job/<id>`. Nothing is merged or pushed for you.

## Try it

You need Linux with systemd, [Bun](https://bun.sh), git and `bwrap`. From a clone of this repository:

```bash
bun install
alias wazzan="bun $PWD/src/cli.ts"
wazzan init
```

Describe a job in `job.json`:

```json
{
  "title": "Ten percent off from ten pieces",
  "project": "shop",
  "kind": "build",
  "why": "Wholesale buyers ask for it every day",
  "do": "Give 10% off a line when its quantity is 10 or more.",
  "done_when": ["ten pieces get the discount, nine do not"],
  "checks": ["python3 -m unittest -q tests.test_price"],
  "protect": ["tests"],
  "repo": "/path/to/your/repo"
}
```

```bash
wazzan add job.json
wazzan serve
```

## Connect an agent

The server listens on `127.0.0.1:3737`. For a cloud agent, put an HTTPS reverse proxy or a tunnel in front of it and tell the server its public address:

```bash
wazzan serve --url https://queue.example.com
wazzan connect my-agent
```

`connect` prints an access code once. In Claude, add a custom connector with the address `https://queue.example.com/mcp` and type the code when it asks. Then tell the agent:

> Take the next job from the queue, do it, and deliver it. If the queue is empty, stop.

The agent sees four tools: `take`, `run`, `note` and `deliver`.

### Several agents, and their projects

Each agent has its own name and code. The name is written in the history of every job it touches (`wazzan show` prints it), and only the agent that took a job can use its lease. A session belongs to the agent that opened it.

By default an agent takes jobs from every project. To limit it to some projects:

```bash
wazzan connect my-agent --projects shop,bank   # only these projects
wazzan connect my-agent                        # new code, same projects
wazzan connect my-agent --projects '*'         # all projects again
wazzan disconnect my-agent                     # remove the agent
```

Connecting again prints a new code and the old one stops working. The list is read again on every call, so a change needs no restart, and an agent that lost a project cannot go on with a job in it. If the `projects` list in `access.json` is damaged (not a list of non-empty names), that agent is rejected altogether rather than given more access. `disconnect` removes the agent, its code and its tokens. `master` is the name of the server key and cannot be used.

## Review

```bash
wazzan show j_32f03281
wazzan diff j_32f03281
wazzan review j_32f03281 accept "read the diff"
wazzan review j_32f03281 changes "nine pieces got it too" --lesson "Test both sides of a limit"
wazzan fetch j_32f03281
```

## Job fields

| Field | Meaning |
|---|---|
| `kind` | `build` for code in a repository, `study` for a written report |
| `checks` | Commands that must exit 0. The agent sees them |
| `protect` | Paths a delivery may not change, such as the tests that judge it |
| `must_not` | Limits, in words |
| `network` | `true` opens the network for the agent and the checks |
| `min_evidence` | Proof files needed, default 1 |
| `priority` | Higher goes first |

Checks run without a network by default. If they need dependencies, keep them in the repository, open `network`, or mount a toolchain read-only with `WAZZAN_TOOLCHAINS=/path/to/toolchain`.

## Limits

- The box is bubblewrap on your kernel, not a virtual machine. A kernel exploit gets out.
- Each command gets 2048 MB of memory, `/tmp` included, and 512 processes. Change them with `WAZZAN_MEMORY_MB` and `WAZZAN_PROCESSES`.
- Disk has no quota per job. A command is killed when the host has less than 2048 MB free, or what you set in `WAZZAN_DISK_FLOOR_MB`.
- Some systems, Ubuntu 24.04 among them, may block the box for normal users. `wazzan init` tests it and prints the reason.
- With `network` on, the agent can send out whatever is in the job's copy of your repository.
- Protect the tests you rely on. Checks are only as good as you write them.
- The server cannot wake an agent. The agent comes when you ask it or on its own schedule.

## Tests

```bash
bun test
```

The suite includes attempts to leave the box: reading host files, planted links, git config that runs code, and the network.

## Licence

MIT. Made by [Kariem Seiam](https://kariem.dev).
