// Runs the mod's checks on a real host and prints what the mod would conclude.
//
//   node --experimental-strip-types tools/try-check.mts <host|local|docker:name> '<cases as JSON>'
//
// Each case is [name, condition, offset?, log?, logOffset?]: a condition as the
// wait tool builds it (see types/index.d.ts); for log_matches the byte offset
// already read (-1 asks only for the size); a log to follow beside it,
// {"path": ..., "error_regex": ...}, and the bytes of it already scanned (-1:
// only what is written from now).

import { spawnSync } from 'node:child_process'

import { judge, script } from '../hooks/checks.ts'

const [host, json] = process.argv.slice(2)
if (!host || !json) {
  console.error("usage: try-check.mts <host|local> '[[\"name\", {\"kind\": ...}]]'")
  process.exit(2)
}

const SSH = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2']

for (const [name, condition, offset = 0, log, logOffset = -1] of JSON.parse(json)) {
  // docker:<container> runs the check in a container, as CI does against SLURM.
  const [cmd, args] =
    host === 'local' ? ['sh', ['-s']] : host.startsWith('docker:') ? ['docker', ['exec', '-i', host.slice(7), 'sh', '-s']] : ['ssh', [...SSH, host, 'sh -s']]
  const started = Date.now()
  const run = spawnSync(cmd, args, { input: script(condition, offset, log, logOffset), encoding: 'utf8', timeout: 120_000 })
  const verdict = judge(condition, { exitCode: run.status ?? 1, stdout: run.stdout ?? '', stderr: run.stderr ?? '' }, offset, log, logOffset)
  console.log(`${String(name).padEnd(24)} ${String(Date.now() - started).padStart(5)} ms  ${JSON.stringify(verdict)}`)
}
