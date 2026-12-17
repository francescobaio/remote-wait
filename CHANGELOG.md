# Changelog

## 0.1.0

First release.

- The `wait` tool: wait on any ssh host, or on this machine, until a process ends, a file appears, a log line matches, GPUs are free, or a shell command succeeds.
- A short ssh connection for each check, retried at the next check when it fails; a notification and one message to Claude after 30 minutes without a usable answer.
- A line above the prompt for each wait (newest log line, time so far, next check, Cancel), and a message that wakes the session when the wait ends or times out.
- `wait_list` and `wait_cancel`.
