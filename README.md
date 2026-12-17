# remote-wait

**Let Claude babysit your training runs.**

[![CI](https://github.com/francescobaio/remote-wait/actions/workflows/ci.yml/badge.svg)](https://github.com/francescobaio/remote-wait/actions/workflows/ci.yml)
[![Claude Code](https://img.shields.io/badge/Claude%20Code-2.1.352%2B-d97757)](https://code.claude.com/docs/en/plugins/mods/overview)
[![License: MIT](https://img.shields.io/github/license/francescobaio/remote-wait)](LICENSE)

**Claude Code only acts when you send it a message.** Start a three-hour training run on a server, ask
Claude to "read the results when it finishes", and Claude has no way to notice that it has finished.
Either you come back and ask, or Claude polls in a loop that breaks easily.

**remote-wait gives Claude an alarm clock.** Claude says what to wait for (a SLURM job, a line in a log,
a process ending, a file, free GPUs) and ends its turn. The mod checks the machine over ssh every minute, shows
the wait above the prompt, and when the moment comes it wakes Claude up with what happened. Claude
then carries on by itself: it reads the results, makes the plot, and tells you.

![Claude starts a wait on a remote server and ends its turn; the line above the prompt follows the training log; when the log says RUN COMPLETE, Claude is woken and reports the final loss](docs/media/demo-short.gif)

<sub>A real run against a remote Ubuntu server, recorded from the terminal, with the waiting sped up. The [slower version](docs/media/demo.gif) is easier to read.</sub>

## Install

1. In a Claude Code terminal session, type:

   ```
   /plugin install remote-wait --marketplace francescobaio/remote-wait
   ```

   Answer `y` to add the marketplace, then pick a scope (user, to have it in every project).
   From a shell, the same is `claude plugin install remote-wait --marketplace francescobaio/remote-wait`.
2. It is active at once, in this session and the next ones: `/plugin` lists `remote-wait` as enabled.
3. Check that Claude can reach your server without a password: `ssh <your-server> true` in your own
   terminal must succeed without asking anything. That is all the setup: nothing is installed on the server.

Update later with `claude plugin update remote-wait@remote-wait`, then `/reload-plugins`.

## Use

Ask Claude in your own words, and say what to do when it's done:

> The training run on gpu-box writes `~/runs/exp3/train.log`. Wait until it says RUN COMPLETE, then plot the loss curve.

> I submitted job 48213 on the cluster. Tell me when it finishes, and why if it fails.

> Tell me when both GPUs on lab-server are free, then start `eval.sh` there.

> My colleague's job `train.py` is running on gpu-box and logs to `~/runs/exp3/train.log`. Wake me when it ends, or at once if it crashes.

Or type a command. It starts the wait at once, without asking Claude, and Claude is woken when it ends:

```
/wait slurm 48213 on cluster -- summarise the results
/wait proc train.py on gpu-box --log ~/runs/exp3/train.log --error Traceback
/wait log ~/runs/exp3/train.log "RUN COMPLETE" on gpu-box
/wait gpu 0 1 on lab-server
/wait file ~/runs/exp3/metrics.json on gpu-box
/wait cmd "test -e ~/runs/exp3/done" on gpu-box
/waits                  # list the waits
/waits cancel w2        # stop one (or: all)
```

What follows `--` is a note for Claude: what to do when the wait ends. `--every <seconds>` and `--label <name>`
work with every kind. Set a **default host** in `/config` (remote-wait → Default host) and `on <host>` can be left out.

What happens next:

1. **Claude starts a wait.** You see a `wait` call and its answer: what the first check found, such as
   `Now: last line: epoch 2/10 loss 1.5532`. Claude tells you it is waiting, and ends its turn.
   If you mention the job's log, Claude follows it too.
2. **You do something else.** Chat with Claude about other things, or leave. A line above the prompt
   shows each wait: `⠼ training run  gpu-box · 25 s  last line: epoch 5/10 loss 0.8564  next check 13 s [ Cancel ]`.
3. **The job ends, and Claude wakes up.** The session gets a message such as
   `✅ "training run" is done on gpu-box: the log has the line: RUN COMPLETE final loss 0.3175`,
   with the last 20 lines of the log, and Claude does what you asked.

If something goes wrong, you hear about it too:

- **The job crashes.** When Claude follows the log with an error pattern (such as
  `Traceback|out of memory|Killed`), a new line matching it ends the wait at once:
  `❌ "training run" failed on gpu-box: ~/runs/exp3/train.log has the line: RuntimeError: CUDA out of memory`,
  with the last lines of the log.
- **The server stops answering.** The line turns yellow and shows the reason, and the wait keeps
  retrying. After 30 minutes of failed checks you get a notification, and Claude gets one message starting with ⚠.
- **It takes too long.** After 12 hours (Claude can choose up to 72), the wait gives up and Claude gets a
  message starting with ⌛, with what the last check saw.

To stop a wait, press **Cancel** on its line, or ask Claude to cancel it.

**Keep Claude Code open and the computer awake.** The checks run inside Claude Code: if you close it,
or the computer sleeps, nothing is checked until it comes back.

## What Claude can wait for

Claude turns your request into one of six conditions. You don't need their names: they are here so you know what is possible.

| Condition | Holds when | Example |
|---|---|---|
| `process_exits` | no process matches a regex on its whole command line (like `pgrep -f`), or a given pid has ended | `pattern: "train\\.py --exp 3"` |
| `file_exists` | a path exists | `path: "~/runs/exp3/metrics.json"` |
| `log_matches` | a line of a file matches a regex. `\r` counts as a line break, so progress bars work. With `only_new`, only lines written after the wait starts count | `regex: "RUN COMPLETE\|Traceback"` |
| `gpu_free` | `nvidia-smi` shows each chosen GPU at or below a memory limit (1000 MB by default) | `gpus: [0, 1]` |
| `command_succeeds` | a shell command exits with 0 | `command: "test $(ls out/*.pt \| wc -l) -ge 4"` |
| `slurm_job` | a SLURM job (or every task of an array) has ended. `COMPLETED` wakes Claude as done; `FAILED`, `TIMEOUT`, `OUT_OF_MEMORY`, `CANCELLED` and the like as failed. The job's output file is followed as its log | `job_id: "48213"` |

`host` is an ssh destination, or `local` for the machine Claude runs on. Any wait can also follow a log:

- `log`: the job's log file. Its newest line is shown while waiting, and its last 20 lines come with the
  message when the wait ends. For `log_matches` it is the file being watched.
- `error_regex`: a line written to `log` after the wait starts that matches it ends the wait at once, as failed.

And `every_seconds` (60 by default, from 15 to 3600), `timeout_hours` (12 by default, 72 at most) and `then`,
a note Claude writes for itself and gets back when the wait ends. Claude also has `wait_list` and `wait_cancel`.

## Why not a loop?

Claude Code already tells Claude when a command it started in the background **on your own machine**
ends. For anything else, Claude would write a loop like this one and run it in the background:

```sh
ssh gpu-box 'while pgrep -f "train.py" > /dev/null; do sleep 60; done'
```

This loop never ends: on gpu-box, the shell running it has `train.py` in its own command line, so
`pgrep` always finds it. Even a correct loop ends when the connection drops, and Claude is then told
that the command has finished. remote-wait avoids both:

- **each check is a short ssh connection of its own**, so a dropped tunnel costs one check, not the wait;
- **a process pattern is matched after the process list comes back**, leaving out the check itself;
- **nothing runs in the conversation** while you wait, so no tokens are spent until the wake-up.

## Needs

- **Claude Code 2.1.352 or later**, in the terminal. CI tests 2.1.352 and the latest release.
- **ssh with a key** to each machine. Checks run with `BatchMode=yes`, so a password prompt never appears.
  Any alias from `~/.ssh/config` works, ProxyCommand and jump hosts included.
- **A POSIX `sh` and `ps` on the machine**, `nvidia-smi` for `gpu_free`, and for `slurm_job` the SLURM
  commands (`scontrol`, and `sacct` where accounting is on) on the machine you ssh to, usually the login node.

Tested with Claude Code 2.1.352 in the terminal on macOS 26, against an Ubuntu 22.04 server (`dash` as `sh`)
reached through a ProxyCommand tunnel, and against the Mac itself. CI also runs real checks against SLURM in a
container: a job that completes, one that fails, one held and cancelled, and an id SLURM never had.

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
- for a followed `log`: `tail -c 8192` for its last lines, and with `error_regex` the bytes written since
  the last check, at most 256 KiB;
- `nvidia-smi --query-gpu=index,memory.used --format=csv,noheader,nounits` for `gpu_free`;
- the command itself for `command_succeeds`, in a subshell with no standard input;
- `scontrol show job -o <id>` for `slurm_job`, and `sacct -n -X -P -j <id>` once the controller has
  forgotten the job (a few minutes after it ends).

A `command_succeeds` command is written in the `wait` call, so you see it in the transcript. Waits are
kept in the session's state: they survive a reload of the mod, and closing Claude Code stops them.

## Troubleshooting

- **"refused the check, and trying again will not help".** The message ends with ssh's own reason. *Host key verification failed*: connect once with `ssh <host>` in your terminal and accept the key. *Permission denied*: the key is missing, or it has a passphrase and is not in your ssh agent (`ssh-add`). *Could not resolve hostname*: the host or the alias is misspelt.
- **A `process_exits` wait never ends.** The pattern matches another process too. The line above the prompt, and `wait_list`, show one process that matched.
- **"scontrol not found".** On many clusters SLURM is loaded by a module in your login shell, but checks run in a non-interactive one. Add SLURM's `bin` folder to `PATH` in a file your shell reads when not interactive (`~/.bashrc` for bash over ssh), and check with `ssh <host> 'command -v scontrol'`.
- **A SLURM job "is no longer known to the scheduler".** It ended long enough ago that the controller forgot it, and accounting is off, so `sacct` can't say how it ended. Its output file still can.
- **"nvidia-smi failed".** The driver is not loaded, or `nvidia-smi` is not on the `PATH` of a non-interactive shell on that machine.
- **No line above the prompt.** Check that `/plugin` lists `remote-wait` as enabled (after an update, run `/reload-plugins`), and that the band above the prompt is not collapsed by the toggle at its right end.
- **The wake-up comes late.** It comes at the first check after the job ends: up to `every_seconds` later, plus the time ssh takes to connect (a second or two through a tunnel).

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
