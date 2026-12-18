<p align="center">
  <img src=".claude-plugin/icon.png" alt="" width="112">
</p>

<h1 align="center">remote-wait</h1>

<p align="center"><b>Let Claude babysit your training runs.</b><br>
It waits for your jobs on remote machines and SLURM clusters, and wakes up when they finish.</p>

<p align="center">
  <a href="https://github.com/francescobaio/remote-wait/actions/workflows/ci.yml"><img src="https://github.com/francescobaio/remote-wait/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://code.claude.com/docs/en/plugins/mods/overview"><img src="https://img.shields.io/badge/Claude%20Code-2.1.352%2B-d97757" alt="Claude Code 2.1.352+"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/francescobaio/remote-wait" alt="License: MIT"></a>
</p>

You start a three-hour training run on a GPU server and tell Claude: *"when it finishes, read the results and
plot the loss."* Claude can't sit and watch, because it only acts when it gets a message. So it does what you would
do in a hurry: it writes a small ssh loop that checks every minute.

That loop is harder to get right than it looks. We used loops like that for a month of training runs, and they
broke in [six different ways](#why-not-just-ask-claude-for-a-loop). One kept finding itself and never ended.
Another went quiet for four hours, and nobody noticed.

**remote-wait is the loop we wish we'd had from the start.** Claude says what to wait for and stops. The mod checks
the machine over ssh, shows you how the job is doing, and wakes Claude the moment the job ends or fails. When you
come back, the plot is already there.

## How it works

```mermaid
sequenceDiagram
    participant You
    participant Claude
    participant M as remote-wait
    participant S as gpu-server
    You->>Claude: Wait until train.log says RUN COMPLETE
    Claude->>M: start a wait on gpu-server
    M->>S: first check over ssh
    M-->>Claude: Waiting. Now: epoch 2/10
    Note over Claude: Claude stops
    loop every minute
        M->>S: a short ssh check
        Note over M: the line above the prompt shows the newest log line
    end
    M->>Claude: "training run" is done: RUN COMPLETE final loss 0.3175
    Claude->>You: The run finished. Final loss 0.3175
```

Claude starts the wait and ends its turn. The mod checks the server right away, then every minute, each time over a
new ssh connection. When the job is done or has failed, it sends the session a message, and Claude carries on
from there as if you had typed it.

## Demo

![Claude starts a wait on a remote server and stops; the line above the prompt follows the training log; when the log says RUN COMPLETE, Claude wakes up and reports the final loss](docs/media/demo-short.gif)

<sub>Recorded from the terminal against a real remote server. The training script is a stand-in, and the waiting is sped up.</sub>

If the run crashes, the wait doesn't sit there until a RUN COMPLETE that will never come. Here the training runs
out of GPU memory at epoch 5. `--error` catches the traceback at the next check, and Claude tells you what went wrong:

![The /wait command watches train.log for RUN COMPLETE with an error pattern; the training runs out of GPU memory; at the next check Claude is woken with the traceback and explains the crash in two sentences](docs/media/demo-crash.gif)

<sub>Same server; this stand-in crashes on purpose.</sub>

## Features

- **Made for SLURM.** Give it a job id. It tells a job that finished from one that failed, timed out or ran out
  of memory, and follows the job's output file by itself.
- **Wakes Claude up, not you.** When the job ends, Claude gets a message with what happened and the last lines
  of the log, and carries on with what you asked.
- **Catches crashes early.** Give it an error pattern such as `Traceback|out of memory`: the first matching line
  in the log ends the wait, instead of hours of waiting on a dead job.
- **Free while it waits.** The checks run outside the conversation and spend no tokens.
- **Robust over flaky connections.** Each check is a short ssh connection of its own, so a dropped VPN or tunnel
  costs one check, not the wait.
- **Nothing to install on the server.** If you can `ssh` into it, it works: GPU boxes, cloud VMs, cluster login
  nodes, or your own machine.

## Install

In Claude Code, type:

```
/plugin install remote-wait --marketplace francescobaio/remote-wait
```

Answer `y`, pick a scope (user, to have it in every project), and it is active at once.

You also need ssh with a key to each machine: `ssh <your-server> true` must work without asking for a password.
For SLURM, `scontrol` must be on the machine you ssh to, usually the login node.

## Use

**Ask in your own words**, and say what to do when it's done. Claude picks the right kind of wait:

> I submitted job 48213 on the cluster. Tell me when it finishes, and why if it fails.

> The training on gpu-box writes `~/exp3/train.log`. When it says RUN COMPLETE, plot the loss curve.

> My colleague's `train.py` is running on gpu-box. Wake me when it ends, or at once if it crashes.

> Tell me when both GPUs on lab-server are free, then start `eval.sh` there.

The mod comes with a skill, `remote-jobs`, that Claude loads by itself when a job runs on another machine. It
starts the job so that it outlives the ssh connection, submits SLURM jobs with `sbatch --parsable`, picks the error
lines worth watching, and on a crash reads the log and explains what went wrong. Without it, Claude tends to
launch the job with a command that stays open until the job ends, so the wait starts too late.

**Or type a command.** It starts the wait at once, without asking Claude:

```
/wait slurm 48213 on cluster -- summarise the results
/wait proc train.py on gpu-box --log ~/exp3/train.log --error Traceback
/wait log ~/exp3/train.log "RUN COMPLETE" on gpu-box
/wait gpu 0 1 on lab-server
/wait file ~/exp3/metrics.json on gpu-box
/wait cmd "test -e ~/exp3/done" on gpu-box
/waits                     # list the waits
/waits cancel w2           # stop one, or all
```

- The text after `--` tells Claude what to do when it wakes up.
- `--log <file>` follows the job's log; `--error <pattern>` ends the wait at once on a matching log line.
- `--every <seconds>` changes how often it checks (60 by default); `--label <name>` names the wait.
- Set a default host in `/config` (remote-wait, Default host) and you can leave out `on <host>`.

**While it waits**, you can keep working with Claude or walk away. A line above the prompt shows how the job is
doing, with a Cancel button:

```
⠼ training run  gpu-box · 25 s  last line: epoch 5/10 loss 0.8564  next check 13 s [ Cancel ]
```

**When it ends**, Claude wakes up with a message saying the job is **done**, has **failed** (an error line in the
log, or a SLURM job that failed, timed out or ran out of memory) or took too long (12 hours by default), with the
last lines of the log. If the server stops answering, the line turns yellow and the wait keeps retrying.

Keep Claude Code open and the computer awake: the checks run inside Claude Code.

## What it can wait for

| Wait for | Ask | Or type |
|---|---|---|
| a SLURM job, or every task of an array | "tell me when job 48213 ends" | `/wait slurm 48213` |
| a process to end, by name or pid | "wake me when train.py stops" | `/wait proc train.py` |
| a line in a log | "wait until train.log says RUN COMPLETE" | `/wait log ~/train.log "RUN COMPLETE"` |
| a file to appear | "tell me when metrics.json is there" | `/wait file ~/out/metrics.json` |
| GPUs to be free | "tell me when GPUs 0 and 1 are free" | `/wait gpu 0 1` |
| any shell command to succeed | "wait until there are 4 checkpoints" | `/wait cmd "test $(ls out/*.pt \| wc -l) -ge 4"` |

Each works on any machine you can ssh into, or on your own machine with `on local`.

## Other agents and herdr

The same checks also come as a plain command, `remote-wait`, for other coding agents and for Claude Code without the mod. It takes the words of `/wait`, checks the same way, and exits when the wait ends: 0 done, 1 failed, 2 gave up, 3 cannot check. Its last lines say what happened, with the end of the job's log and your note.

For now it runs from a copy of this repository, with Node 16 or later:

```bash
git clone https://github.com/francescobaio/remote-wait ~/remote-wait
~/remote-wait/cli/remote-wait --help
```

Start it in the background, so the terminal stays free. In [herdr](https://herdr.dev), from the agent's terminal:

```bash
hc run --bg --name training ~/remote-wait/cli/remote-wait slurm 48213 on cluster --error 'Traceback|out of memory' -- read the scores
```

herdr starts it with its own environment, not the agent's, so give the full path.

When it exits, herdr types its last lines into the agent that started it, and the agent wakes up. Any agent that is told when its background commands end works the same way: it starts `remote-wait` in the background and ends its turn.

## Why not just ask Claude for a loop?

Claude can wait for a remote job without this mod. It writes a loop and runs it in the background, like this one:

```sh
ssh gpu-box 'while pgrep -f "train.py" > /dev/null; do sleep 60; done'
```

It mostly works. Here is what broke for us in a month of runs on our own GPU server:

| What broke | What remote-wait does |
|---|---|
| `pgrep -f` found the loop itself, so the loop never ended | leaves its own check out of the process list |
| the tunnel dropped, and Claude was told the job had finished | opens a new ssh connection for every check |
| a shell mistake made every check fail, silently, for four hours | turns the line above the prompt yellow, and tells you after 30 minutes |
| finished jobs went unnoticed for two hours | runs tested checks, and reports what it sees from the first one |
| progress bars (`\r`) confused the search in the log | treats `\r` as a line break |
| a `grep` with no match looked like a failed check, and events were lost | never reads an answer cut short as a result |

Claude Code already wakes Claude when a command it started on your own machine ends. remote-wait covers the rest:
other machines, clusters, and jobs Claude did not start.

<details>
<summary><b>If something goes wrong</b></summary>

- **"refused the check"**: run `ssh <host>` once in your terminal to accept the host key, or `ssh-add` your key.
- **"scontrol not found"**: add SLURM's `bin` folder to `PATH` in `~/.bashrc` on the login node.
- **A process wait never ends**: the name matches another process too. Use a more specific name, or the pid.
- **No line above the prompt**: check that `/plugin` lists remote-wait as enabled. After an update, run `/reload-plugins`.

</details>

<details>
<summary><b>What runs on your server</b></summary>

Each check runs one command on your machine,
`ssh -T -o BatchMode=yes -o ConnectTimeout=20 <host> sh -s`, and sends it a short POSIX shell script that
prints the host's time and then reads:

- `ps` for a process;
- `test -e` for a file;
- `tail -c` for a log, reading only what is new since the last check;
- `nvidia-smi --query-gpu=index,memory.used` for GPUs;
- `scontrol show job` for a SLURM job, and `sacct` once the scheduler has forgotten it;
- your command, for `cmd`, which you can read in the transcript.

Nothing is installed or left running on the server, and the mod calls no other service.

</details>

## Contributing

Bug reports, ideas and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains how to run the mod
from a clone, run the tests (including real checks against SLURM in a container) and add a new kind of wait.

If remote-wait saves you a few hours of babysitting, a star helps others find it.

## License

[MIT](LICENSE). Changes are in the [changelog](CHANGELOG.md).
