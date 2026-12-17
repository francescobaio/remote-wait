# remote-wait

[![CI](https://github.com/francescobaio/remote-wait/actions/workflows/ci.yml/badge.svg)](https://github.com/francescobaio/remote-wait/actions/workflows/ci.yml)
[![Claude Code](https://img.shields.io/badge/Claude%20Code-2.1.352%2B-d97757)](https://code.claude.com/docs/en/plugins/mods/overview)
[![License: MIT](https://img.shields.io/github/license/francescobaio/remote-wait)](LICENSE)

A Claude Code mod that lets Claude wait for jobs on other machines (a training run, a pipeline,
GPUs becoming free) and wakes it up when they are done, so it never has to babysit them with a `sleep` loop.

![Claude starts a wait on a remote server and ends its turn; the line above the prompt follows the training log; when the log says RUN COMPLETE, Claude is woken and reports the final loss](docs/media/demo.gif)

<sub>A real run against a remote Ubuntu server, recorded from the terminal. The waiting part plays 4× faster.</sub>

- **One call, then Claude is free.** Claude starts a wait with the `wait` tool and ends its turn. No polling in the conversation, no tokens spent while the job runs.
- **Woken with the answer.** When the condition holds, the session gets a message with what happened (the log line, the command's output) and the note Claude left for itself, and goes on from there.
- **Built for flaky connections.** Each check is a short ssh connection of its own, so a dropped tunnel costs one check, not the wait. If the checks keep failing for 30 minutes, you and Claude hear about it once.
- **Five things to wait for:** a process ends, a file appears, a log line matches, GPUs are free, or any shell command succeeds.
- **A line above the prompt** for each wait: what the last check saw (for a log, its newest line), the time so far, the next check, and a Cancel button.
- **Nothing to install on the server.** Checks are small POSIX `sh` scripts sent over ssh. They only read, unless Claude waits on a command of its own.

Without it, Claude writes a loop like this one and runs it in the background:

```sh
ssh gpu-box 'while pgrep -f "train.py" > /dev/null; do sleep 60; done'
```

This loop never ends: on gpu-box, the shell running it has `train.py` in its own command line, so
`pgrep` always finds it. Even a correct loop ends when the connection drops, and Claude is then told
that the command has finished.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install remote-wait --marketplace francescobaio/remote-wait
```

Answer `y` to add the marketplace, then pick a scope (user is the usual one). From a shell:

```bash
claude plugin install remote-wait --marketplace francescobaio/remote-wait
```

Update with `claude plugin update remote-wait@remote-wait`, then restart Claude Code.

### Needs

- **Claude Code 2.1.352 or later.** CI tests 2.1.352 and the latest release.
- **ssh with a key** to each machine. Checks run with `BatchMode=yes`, so a password prompt never appears. Any alias from `~/.ssh/config` works, ProxyCommand and jump hosts included.
- **A POSIX `sh` and `ps` on the machine**, and `nvidia-smi` for `gpu_free`.

Tested with Claude Code 2.1.352 in the terminal on macOS 26, against an Ubuntu 22.04 server (`dash` as `sh`) reached
through a ProxyCommand tunnel, and against the Mac itself.

## Use

Ask in your own words:

> The training run on gpu-box writes `~/runs/exp3/train.log`. Wait until it says RUN COMPLETE, then tell me the final loss.

> Tell me when both GPUs on lab-server are free.

> Wait until `train.py` is no longer running on gpu-box, then show me the end of its log.

Claude turns the request into one of five conditions:

| Condition | Holds when | Example |
|---|---|---|
| `process_exits` | no process matches a regex on its whole command line (like `pgrep -f`), or a given pid has ended | `pattern: "train\\.py --exp 3"` |
| `file_exists` | a path exists | `path: "~/runs/exp3/metrics.json"` |
| `log_matches` | a line of a file matches a regex. `\r` counts as a line break, so progress bars work. With `only_new`, only lines written after the wait starts count | `regex: "RUN COMPLETE\|Traceback"` |
| `gpu_free` | `nvidia-smi` shows each chosen GPU at or below a memory limit (1000 MB by default) | `gpus: [0, 1]` |
| `command_succeeds` | a shell command exits with 0 | `command: "test $(ls out/*.pt \| wc -l) -ge 4"` |

`host` is an ssh destination, or `local` for the machine Claude runs on. Any wait can also follow a log:

- `log`: the job's log file. Its newest line is shown while waiting, and its last 20 lines come with the
  message when the wait ends. For `log_matches` it is the file being watched.
- `error_regex`: a line written to `log` after the wait starts that matches it (such as
  `Traceback|out of memory|Killed`) ends the wait at once, as failed.

A wait also takes `every_seconds` (60 by default, from 15 to 3600), `timeout_hours` (12 by default,
72 at most) and `then`, a note Claude gets back when the wait ends. Claude has `wait_list` and `wait_cancel` too.

Claude Code already tells Claude when a command it started in the background **on your own
machine** ends. remote-wait is for everything else: other machines, jobs someone else started,
and conditions that are not a command ending.

## What you see

| When | You see |
|---|---|
| The wait starts | The `wait` call, and its answer: what the first check found (`Now: last line: epoch 2/10 loss 1.5532`) |
| While it runs | A line above the prompt: `⠼ training run  gpu-server · 25 s  last line: epoch 5/10 loss 0.8564  next check 13 s [ Cancel ]` |
| The host stops answering | The line turns yellow with the reason. After 30 minutes, a notification, and one message to Claude starting with ⚠ |
| It's done | A message that starts a turn: `✅ "training run" is done on gpu-server: the log has the line: RUN COMPLETE final loss 0.3175`, with the last lines of the followed log |
| The job crashes | With `error_regex`, at once: `❌ "training run" failed on gpu-server: train.log has the line: RuntimeError: CUDA out of memory` |
| It times out | A message starting with ⌛, with what the last check saw |

## What it runs

The mod calls no service and no model. Each check runs one command on this machine:

```
ssh -T -o BatchMode=yes -o ConnectTimeout=20 \
    -o ServerAliveInterval=15 -o ServerAliveCountMax=2 <host> sh -s
```

or `sh -s` for `local`. It writes a short script to its standard input, and the script prints the
host's UTC time and then reads:

- `ps -eo pid=,ppid=,args=` (or `ps -p <pid>`) for `process_exits`. The pattern is matched here,
  after the list comes back. The check's own shell and every process above it are left out, so the
  check never finds itself;
- `test -e <path>` for `file_exists`;
- `wc -c`, then `tail -c +<offset> | head -c 1048576` for `log_matches`, so each check reads only what
  is new, at most 1 MiB;
- for a followed `log`: `tail -c 8192` for its last lines and, with `error_regex`, the bytes written
  since the last check, at most 256 KiB;
- `nvidia-smi --query-gpu=index,memory.used --format=csv,noheader,nounits` for `gpu_free`;
- the command itself for `command_succeeds`, in a subshell with no standard input.

A `command_succeeds` command is written in the `wait` call, so you see it in the transcript. Waits are
kept in the session's state: they survive a reload of the mod, and closing Claude Code stops them.

## Troubleshooting

- **"refused the check, and trying again will not help".** The message ends with ssh's own reason. *Host key verification failed*: connect once with `ssh <host>` in your terminal and accept the key. *Permission denied*: the key is missing, or it has a passphrase and is not in your ssh agent (`ssh-add`). *Could not resolve hostname*: the host or the alias is misspelt.
- **A `process_exits` wait never ends.** The pattern matches another process too. The line above the prompt, and `wait_list`, show one process that matched.
- **"nvidia-smi failed".** The driver is not loaded, or `nvidia-smi` is not on the `PATH` of a non-interactive shell on that machine.
- **No line above the prompt.** Check that `/plugin` lists `remote-wait` as enabled, and that the band above the prompt is not collapsed by the toggle at its right end.
- **The wake-up comes late.** It comes at the first check after the job ends: up to `every_seconds` later, plus the time ssh takes to connect (a second or two through a tunnel).

## How it works

```mermaid
sequenceDiagram
    participant You
    participant Claude
    participant M as remote-wait
    participant S as gpu-server
    You->>Claude: Wait until train.log says RUN COMPLETE
    Claude->>M: wait(host, log_matches, ...)
    M->>S: first check (ssh … sh -s)
    M-->>Claude: Waiting (w1). Now: epoch 2/10
    Note over Claude: Claude ends its turn
    loop every N seconds
        M->>S: a short ssh check
        Note over M: the line above the prompt shows the newest log line
    end
    M->>Claude: "training run" is done: RUN COMPLETE final loss 0.3175
    Claude->>You: The run finished. Final loss 0.3175
```

The mod registers the `wait` tool and checks once right away. It starts no wait if the condition
already holds, or if ssh fails for a reason that retrying won't fix (an unknown host, a rejected key).
A timer then runs each due check. Every line the script prints for the mod starts with a marker, and
the script always ends with an end mark. An answer without it means the connection or the shell
failed, so the mod retries at the next check instead of judging. When the condition holds, the mod
submits a message to the session, which starts a turn for Claude.

## Develop

```bash
git clone https://github.com/francescobaio/remote-wait && cd remote-wait
claude --plugin-dir .                 # a session with the clone's mod, reloaded as you save
claude plugin validate .
claude plugin test .
npx -p typescript@5.9 tsc -p .        # after one run of claude --plugin-dir .
node --experimental-strip-types tools/try-check.mts gpu-box '[["gpus", {"kind": "gpu_free"}]]'
```

`tools/try-check.mts` runs the real checks on a real machine and prints what the mod would conclude.
[CONTRIBUTING.md](CONTRIBUTING.md) explains the layout and how to add a kind of condition.

## License

[MIT](LICENSE). Changes are in the [changelog](CHANGELOG.md).
