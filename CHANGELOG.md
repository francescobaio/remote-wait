# Changelog

## Unreleased

- `remote-wait`, the same checks as a command for other coding agents and herdr: the words of `/wait`, exit codes 0 done, 1 failed, 2 gave up, 3 cannot check. Built into one JavaScript file that runs on Node 16 or later. A path the local shell turned from `~/...` into a local one is read under the remote home again; a job that has ended with an error line at the end of its log is a failure; and "done" says when the followed log was never found.
- Fixed: an error line in a followed log that did not exist when the wait started, written before the next check, was missed.

## 0.3.0

- The `remote-jobs` skill: how to start a job on a remote machine so that it outlives the ssh connection, submit to SLURM, choose `error_regex`, and what to do when woken. Claude loads it by itself.

## 0.2.0

- `/wait` starts a wait from a command line, without a model call: `/wait slurm 48213 on cluster -- summarise it`. `/waits` lists the waits and `/waits cancel <id|all>` stops them. A default host can be set in `/config`.
- `slurm_job`: wait for a SLURM job or array to end. COMPLETED wakes Claude as done; FAILED, TIMEOUT, OUT_OF_MEMORY, CANCELLED and the like as failed. The job's output file is followed as its log. Checked in CI against SLURM in a container.
- `log`: any wait can follow the job's log. Its newest line shows on the line above the prompt, and its last 20 lines come with the message when the wait ends.
- `error_regex`: a new line of that log matching it ends the wait at once, with a ❌ message.
- A process wait that matches several processes names one of them.
- A log line that quotes the mod's own marks is read as a log line.

## 0.1.0

First release.

- The `wait` tool: wait on any ssh host, or on this machine, until a process ends, a file appears, a log line matches, GPUs are free, or a shell command succeeds.
- A short ssh connection for each check, retried at the next check when it fails; a notification and one message to Claude after 30 minutes without a usable answer.
- A line above the prompt for each wait (newest log line, time so far, next check, Cancel), and a message that wakes the session when the wait ends or times out.
- `wait_list` and `wait_cancel`.
