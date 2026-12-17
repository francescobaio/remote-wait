// Runs the mod's checks on a real host and prints what the mod would conclude.
//
//   node --experimental-strip-types tools/try-check.mts <host|local> '<cases as JSON>'
//
// Each case is [name, condition] or [name, condition, offset]: a condition as the
// wait tool builds it (see types/index.d.ts), and for log_matches the byte offset
// already read (-1 asks only for the size).

import { spawnSync } from 'node:child_process'

import { judge, script } from '../hooks/checks.ts'

const [host, json] = process.argv.slice(2)
if (!host || !json) {
  console.error("usage: try-check.mts <host|local> '[[\"name\", {\"kind\": ...}]]'")
  process.exit(2)
}

const SSH = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2']

for (const [name, condition, offset = 0] of JSON.parse(json)) {
  const [cmd, args] = host === 'local' ? ['sh', ['-s']] : ['ssh', [...SSH, host, 'sh -s']]
  const started = Date.now()
  const run = spawnSync(cmd, args, { input: script(condition, offset), encoding: 'utf8', timeout: 120_000 })
  const verdict = judge(condition, { exitCode: run.status ?? 1, stdout: run.stdout ?? '', stderr: run.stderr ?? '' }, offset)
  console.log(`${String(name).padEnd(24)} ${String(Date.now() - started).padStart(5)} ms  ${JSON.stringify(verdict)}`)
}
