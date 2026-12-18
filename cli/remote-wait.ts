// remote-wait as a command, for any agent: it takes the same words as /wait, checks now and then every
// minute (each check a new ssh connection), and exits when the wait ends. Run it in the background: a tool
// that reports a finished command (herdr's note to its parent agent, an agent's background-command notice)
// then hands its last lines to the agent.
//
// Exit codes: 0 done, 1 failed, 2 gave up, 3 cannot check (bad input, or ssh refused for good).

import { argvFor, describe, duration, judge, script, tailLines, type LogSeen } from '../hooks/checks.ts'
import { parseWait, WAIT_USAGE } from '../hooks/commands.ts'
import { conditionOf, logOf, str } from '../hooks/input.ts'
import type { RemoteWaitLog } from '../types/index.d.ts'

export type Answer = { exitCode: number; stdout: string; stderr: string }

/** What the command needs from the world, so tests can stand in for it. */
export type World = {
  run: (argv: string[], stdin: string) => Promise<Answer>
  now: () => number
  sleep: (ms: number) => Promise<void>
  print: (line: string) => void
  /** The local home, to undo the shell's `~` in remote paths. */
  home: string
  /** Stands in for a missing `on <host>`. */
  defaultHost: string
}

export const DONE = 0
export const FAILED = 1
export const GAVE_UP = 2
export const CANNOT_CHECK = 3

export const USAGE = [
  'remote-wait: wait for a job on another machine, and exit when it ends.',
  '',
  ...WAIT_USAGE.replaceAll('/wait ', 'remote-wait ').replaceAll('for Claude', 'for the agent').split('\n'),
  'Also: --hours <n> (give up after n hours, 12 by default, at most 72).',
  'Exit codes: 0 done, 1 failed, 2 gave up, 3 cannot check.',
  'Run it in the background (herdr: hc run --bg remote-wait ...).',
]

const MAX_HOURS = 72

/** The words as /wait reads them: a word with spaces or quotes is quoted again. */
export function joinArgs(args: string[]): string {
  return args
    .map(a => (a === '' || /[\s"']/.test(a) ? (a.includes("'") ? `"${a}"` : `'${a}'`) : a))
    .join(' ')
}

/** A local path the shell made of `~/...`, given back as `~/...` for the remote host. */
function remotePath(path: string, home: string): string {
  if (!home) return path
  if (path === home) return '~'
  return path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path
}

export async function main(args: string[], world: World): Promise<number> {
  const say = world.print
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    USAGE.forEach(l => say(l))
    return args.length === 0 ? CANNOT_CHECK : DONE
  }
  let hours = 12
  const words = [...args]
  const h = words.indexOf('--hours')
  if (h >= 0 && h < (words.includes('--') ? words.indexOf('--') : words.length)) {
    hours = Number(words[h + 1])
    if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_HOURS) {
      say(`remote-wait: --hours takes a number of hours, more than 0 and at most ${MAX_HOURS}.`)
      return CANNOT_CHECK
    }
    words.splice(h, 2)
  }
  const at = words.indexOf('--')
  const note = at >= 0 ? words.slice(at + 1).join(' ').trim() : ''
  const input = parseWait(joinArgs(at >= 0 ? words.slice(0, at) : words), world.defaultHost)
  if (typeof input === 'string') {
    say(input.replaceAll('/wait ', 'remote-wait '))
    return CANNOT_CHECK
  }
  const host = String(input.host)
  if (host !== 'local') {
    for (const key of ['path', 'log'] as const) {
      const given = str(input[key])
      if (!given) continue
      const back = remotePath(given, world.home)
      if (back !== given) {
        say(`remote-wait: reading ${given} as ${back} on ${host} (the local shell had turned ~ into this machine's home).`)
        input[key] = back
      }
    }
  }
  const condition = conditionOf(input)
  if (typeof condition === 'string') {
    say(`remote-wait: ${condition}`)
    return CANNOT_CHECK
  }
  const logInput = logOf(input, condition)
  if (typeof logInput === 'string') {
    say(`remote-wait: ${logInput}`)
    return CANNOT_CHECK
  }
  let log: RemoteWaitLog | undefined = logInput
  const label = str(input.label) ?? describe(condition)
  const everyMs = Math.max(15, Number(input.every_seconds ?? 60)) * 1000
  const started = world.now()
  const deadline = started + hours * 3_600_000
  const noteText = note ? `\nNote from when it started: ${note}` : ''
  let offset = condition.kind === 'log_matches' ? (condition.only_new ? -1 : 0) : 0
  let logOffset = -1
  let checks = 0
  let failingSince: number | undefined
  let lastSeen: LogSeen | undefined

  const clock = () => new Date(world.now()).toISOString().slice(11, 19)
  const after = () => `after ${duration(world.now() - started)}, ${checks} ${checks === 1 ? 'check' : 'checks'}`
  const tail = (seen: LogSeen | undefined) => (log ? tailLines(log.path, seen ?? lastSeen) : '')
  const neverFound = (seen: LogSeen | undefined) =>
    log?.error_regex && (seen ?? lastSeen)?.isMissing
      ? `\nThe log ${log.path} was never found on ${host}, so no error line could be seen in it: check the path before taking this as a success.`
      : ''

  say(`remote-wait: "${label}" on ${host}: waiting until ${describe(condition)}, checking every ${everyMs / 1000} s.`)
  for (;;) {
    const answer = await world.run(argvFor(host), script(condition, offset, log, logOffset))
    const v = judge(condition, answer, offset, log, logOffset)
    checks++
    if ('log' in v && v.log) lastSeen = v.log
    if (v.kind === 'met') {
      // An error written before the wait started is not scanned for, but a job that has ended with one at the end of its log failed.
      const errorRe = log?.error_regex !== undefined ? new RegExp(log.error_regex) : undefined
      const bad = errorRe ? [...(v.log?.tail ?? [])].reverse().find(l => errorRe.test(l)) : undefined
      if (bad !== undefined) {
        say(`FAILED: "${label}" on ${host}: ${v.detail}, and the end of ${log?.path} has the line: ${bad} (${after()}).${tail(v.log)}${noteText}`)
        return FAILED
      }
      say(`DONE: "${label}" on ${host}: ${v.detail} (${after()}).${tail(v.log)}${neverFound(v.log)}${noteText}`)
      return DONE
    }
    if (v.kind === 'failed') {
      say(`FAILED: "${label}" on ${host}: ${v.detail} (${after()}).${tail(v.log)}${noteText}`)
      return FAILED
    }
    if (v.kind === 'no_answer' && v.isPermanent) {
      say(`CANNOT CHECK: "${label}" on ${host} refused the check, and trying again will not help: ${v.note}${noteText}`)
      return CANNOT_CHECK
    }
    if (v.kind === 'not_yet') {
      failingSince = undefined
      offset = v.offset ?? offset
      if (!log && v.followLog) log = { path: v.followLog }
      if (v.log?.offset !== undefined) logOffset = v.log.offset
      const last = v.log?.isMissing ? `${log?.path} not there yet` : v.log?.tail.at(-1)
      const parts = [v.note, last && !v.note.includes(last) ? `last line: ${last}` : ''].filter(Boolean)
      say(`[${clock()}] ${parts.join(' · ')}`)
    } else {
      // No usable answer (a dropped connection) or one the check cannot judge: the wait goes on, as in the mod.
      failingSince ??= world.now()
      const what = v.kind === 'problem' ? `could not judge: ${v.note}` : `no answer from ${host}: ${v.note}`
      say(`[${clock()}] ${what} (failing for ${duration(world.now() - failingSince)}; still trying)`)
    }
    if (world.now() + everyMs > deadline) {
      say(`GAVE UP: "${label}" on ${host}: ${describe(condition)} never held (${after()}).${tail(undefined)}${noteText}`)
      return GAVE_UP
    }
    await world.sleep(everyMs)
  }
}
