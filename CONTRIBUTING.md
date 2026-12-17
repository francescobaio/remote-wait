# Contributing to remote-wait

Thanks for helping. Bug reports, ideas and pull requests are all welcome.

## Reporting a bug

Open an issue with the **Bug report** template. Most useful:

- your Claude Code version (`claude --version`) and your terminal;
- the operating system of the host you waited on, and how you reach it (plain ssh, a ProxyCommand, a jump host);
- what you asked Claude, and the `wait` call it made (it is shown in the transcript);
- what you expected, and what happened instead;
- if a check misbehaves, its output from `tools/try-check.mts` (below).

## Running the mod from a clone

```sh
git clone https://github.com/francescobaio/remote-wait
cd remote-wait
claude --plugin-dir .
```

The session loads the mod from the folder and reloads it when you save a file.
Claude Code writes the mod's type declarations into `.claude-plugin/types/` the first time it loads
the mod. That folder is ignored by git.

## Checks before a pull request

```sh
claude plugin validate .                    # the manifest and the hooks module, as the engine reads them
claude plugin test .                        # tests/*.test.tsx, against the engine's test kit
npx -p typescript@5.9 tsc -p .              # types (after one `claude --plugin-dir .` run, see above)
```

All three must pass. The tests mock ssh and the clock, so they run anywhere in under a second. CI runs
the first two on Ubuntu and macOS, with the oldest supported and the latest Claude Code, plus a few real
checks in the runner's own shell.

## Trying a check on a real host

The tests cannot tell whether a script really works in a remote shell. `tools/try-check.mts`
runs the scripts the mod would send, on a real host, and prints what the mod would conclude:

```sh
node --experimental-strip-types tools/try-check.mts local \
  '[["log", {"kind": "log_matches", "path": "/tmp/train.log", "regex": "RUN COMPLETE"}]]'

node --experimental-strip-types tools/try-check.mts gpu-box \
  '[["gpus", {"kind": "gpu_free"}], ["job", {"kind": "process_exits", "pattern": "train\\.py"}]]'
```

`docker:<container>` in place of a host runs the checks in a container: CI uses it for `tools/ci-slurm.sh`, against SLURM in `nathanhess/slurm:base-root`. It needs Node 22.6 or newer. Please try a change to a script on both a Linux host and macOS
(`local` on a Mac is enough). The scripts must stay plain POSIX `sh`, because the host may have
nothing else.

## How the code is laid out

| File | What it does |
|---|---|
| `hooks/checks.ts` | Pure functions: the shell script for each condition (`script`), how its answer is read (`judge`), and the words for the band and the messages. No `$`, so it can run under Node too. |
| `hooks/register.tsx` | The mod: the `wait`, `wait_cancel` and `wait_list` tools, the timer that runs due checks, the band above the prompt, and the wake-up messages. |
| `types/index.d.ts` | The state the mod keeps (`$.state`), so it survives a reload. |
| `tests/remote-wait.test.tsx` | Behaviour tests: a fake host answers each check, a mock clock moves time. |
| `tools/try-check.mts` | Runs real checks against a real host (above). |

The protocol between a script and `judge` is simple. Every line meant for the mod starts with `__RW__`,
and the script always ends with `__RW__ end`. An answer without that end mark means the
connection or the shell failed. In that case the mod retries at the next check and does not judge.

## Adding a kind of condition

1. Add its shape to `RemoteWaitCondition` in `types/index.d.ts`.
2. In `hooks/checks.ts`, write its script in `script` (POSIX `sh`, marked output lines), read the
   answer in `judge`, and describe it in `describe`.
3. In `hooks/register.tsx`, add it to `KINDS`, to the input schema (`WAIT_SCHEMA`) and to `conditionOf`,
   which checks the input.
4. Add a test where the fake host answers as a real one would: copy a real answer from `try-check`.
5. Run it on a real host with `try-check`, and say in the pull request where you ran it.

## Pull requests

- One change per pull request, with a short description: the problem, then what changed.
- For a change you can see (the band, the messages), add a screenshot or a short recording, before and after.
- New behaviour comes with a test. A bug fix comes with a test that fails without the fix.
- Keep the checks read-only. A check must never start, change or stop anything on the host.

## Code of conduct

Be kind and assume good intent. Critique code and ideas, never people.
