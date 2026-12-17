---
name: remote-jobs
description: How to start and watch long jobs on remote machines and SLURM clusters with remote-wait. Use whenever you start, submit or are asked to keep an eye on a job that runs on another machine over ssh (a training run, an evaluation, sbatch, nohup, tmux), or when the person asks to be told when a job ends or fails.
---

# Remote jobs

The `wait` tool of remote-wait (`mcp__remote-wait__wait`) checks a condition on a host over ssh and wakes this
session with a message when it holds. Use it for every job that runs on another machine. Do not wait with `sleep`
loops, and do not keep an ssh session open to wait.

## Starting a job on a remote machine

1. Start it detached, with its output in a log file, so it outlives the ssh connection, and print its pid:

   ```sh
   ssh -n <host> 'cd <dir> || exit 1; nohup <command> > <log> 2>&1 < /dev/null & echo $!'
   ```

   Keep the `;` after `cd`: with `cd <dir> && nohup ... &` the whole line goes to the background, ssh stays open
   until the job ends, and `$!` is not the job's pid. The command should return within seconds.

2. In the same turn, start a wait:
   - `kind: process_exits` with that `pid`;
   - `log`: the log file, so the person sees its newest line and you get its last lines at the end;
   - `error_regex`: the lines that mean the job is dead (see below), so a crash wakes you at once;
   - `label`: a short name for the job;
   - `then`: what the person asked you to do once it ends.
3. Tell the person in one or two lines what you started and what you are waiting for, then end your turn.
   Do not check on the job by hand in between.

## SLURM

1. Submit with `sbatch --parsable <script>`. It prints the job id, or `id;cluster`: keep the number.
2. Wait with `kind: slurm_job` and `job_id`. The job's output file is followed by itself; pass `log` only when
   the job writes its progress somewhere else.
3. For an array, wait on the array's id: the wait ends when every task has ended.

## Choosing error_regex

Match the lines that mean the job is dead, not warnings:

- Python and PyTorch: `Traceback|CUDA out of memory|OutOfMemoryError|NCCL error|Killed`
- shell scripts: `command not found|No such file or directory|Segmentation fault`
- a loss that blew up: add `loss[^0-9]*nan` only when the log prints the loss as `nan`.

A bare `error` also matches normal lines such as "error rate": leave it out.

## How often to check

`every_seconds` is 60 by default. Use 15 to 30 for a job of a few minutes and 300 for a run of many hours.
`timeout_hours` is 12 by default: raise it, up to 72, for longer runs.

## When you are woken

- **done**: read the end of the log or the results it names, then do what `then` says.
- **failed**: quote the error line, give the likely cause in a sentence or two, and propose a fix. Do not restart
  the job or change its code without asking.
- **gave up**, or the host stopped answering: say so, check the host once, and ask before starting a new wait.

## Other waits

- A job someone else started: `process_exits` with a `pattern` on its command line, or its `pid`.
- Free GPUs before starting a job: `gpu_free`; start the job when you are woken.
- A result file: `file_exists`. A line in a log: `log_matches`.
- A job you started yourself on this machine with `run_in_background` needs no wait: you are told when it ends.
