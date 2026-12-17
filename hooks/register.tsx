import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { RemoteWait, RemoteWaitCondition, RemoteWaitLog } from '../types'
import { describe, duration, judge, script, type LogSeen, type Verdict } from './checks'
import { parseWait, WAIT_USAGE } from './commands'

const waits = atom({ plugin: 'remote-wait', key: 'waits' } as const, [] as RemoteWait[])
const seq = atom({ plugin: 'remote-wait', key: 'seq' } as const, 0)
/** The time the band draws with, moved on every second while a wait runs. */
const clockNow = atom({ plugin: 'remote-wait', key: 'now' } as const, 0)

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']

const TICK_MS = 5_000
const CHECK_TIMEOUT_MS = 120_000
/** After this long without a usable answer, the person and the session hear of it, once. */
const FAILING_ALERT_MS = 30 * 60_000

const SSH = [
  'ssh',
  '-T',
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=20',
  '-o', 'ServerAliveInterval=15',
  '-o', 'ServerAliveCountMax=2',
]

function argvFor(host: string): string[] {
  return host === 'local' ? ['sh', '-s'] : [...SSH, host, 'sh -s']
}

const KINDS = ['process_exits', 'file_exists', 'log_matches', 'gpu_free', 'command_succeeds', 'slurm_job'] as const

const WAIT_DESCRIPTION = [
  'Wait for something on a remote machine (over ssh) or on this one, without polling it yourself.',
  'Use it in place of a sleep or polling loop whenever you would wait for a job: a process to end, a file to appear,',
  'a line in a log, GPUs to be free, a SLURM job to end, or any shell command to succeed.',
  'It checks once now and answers at once with what it sees. Then it checks in the background every every_seconds,',
  'reconnecting each time, so a dropped connection costs one check, not the wait. When the condition holds it sends',
  'this session a message saying so (with the matching line or the command output), so after starting a wait you can',
  'end your turn. host is an ssh destination as you would type it (an alias from ~/.ssh/config works; keys only, no',
  'password prompt), or "local". The checks run with `sh -s` on the host.',
  'When the job writes a log, pass it as `log`: the person sees its newest line while waiting, and you get its last lines',
  'when the wait ends. Pass `error_regex` too (e.g. "Traceback|out of memory|Killed") to be woken at once if the job fails.',
  'Not needed for a command you started yourself on this machine with run_in_background: you are already told when it',
  'ends. Use it for jobs on other machines, jobs you did not start, and conditions that are not your own command ending.',
].join(' ')

const WAIT_SCHEMA = {
  type: 'object',
  properties: {
    host: { type: 'string', description: 'ssh destination (alias, user@host) or "local"' },
    kind: {
      type: 'string',
      enum: [...KINDS],
      description:
        'process_exits: no process matches `pattern` (a regex on the full command line, as pgrep -f) or `pid` has ended. ' +
        'file_exists: `path` exists. log_matches: a line of the file `path` matches the regex `regex` (lines split on \\n and \\r). ' +
        'gpu_free: nvidia-smi shows each GPU in `gpus` (all when left out) using at most `max_memory_mb`. ' +
        'command_succeeds: the POSIX shell `command` exits 0. ' +
        "slurm_job: the SLURM job `job_id` ends (on the cluster's login node); COMPLETED wakes you as done, FAILED, TIMEOUT, OUT_OF_MEMORY, CANCELLED and the like as failed, and the job's output file is followed as `log` unless you give one.",
    },
    label: { type: 'string', description: 'a short name for the wait, shown to the person (e.g. the job name)' },
    pattern: { type: 'string', description: 'process_exits: regex matched against each process command line' },
    pid: { type: 'integer', description: 'process_exits: a process id on the host' },
    path: { type: 'string', description: 'file_exists, log_matches: the path on the host (~/ allowed)' },
    regex: { type: 'string', description: 'log_matches: JavaScript regular expression tested on each line' },
    only_new: { type: 'boolean', description: 'log_matches: ignore what the file holds now, only new lines count (default false)' },
    gpus: { type: 'array', items: { type: 'integer' }, description: 'gpu_free: GPU indices; all when left out' },
    max_memory_mb: { type: 'integer', description: 'gpu_free: memory in use at or under which a GPU counts as free (default 1000)' },
    command: { type: 'string', description: 'command_succeeds: shell command run with sh on the host; keep it quick and read-only' },
    job_id: { type: 'string', description: 'slurm_job: the job id sbatch printed, e.g. "48213", or one array task, "48213_7"' },
    every_seconds: { type: 'integer', description: 'seconds between checks (default 60, at least 15)' },
    timeout_hours: { type: 'number', description: 'give up after this long and say so (default 12, at most 72)' },
    log: {
      type: 'string',
      description: "a log file on the host to follow beside the condition (the job's log): its newest line is shown while waiting, its last lines come with the message when the wait ends. For log_matches it is `path` when left out",
    },
    error_regex: {
      type: 'string',
      description: 'with `log`: JavaScript regular expression; a line written to the log after the wait starts that matches it ends the wait at once as failed (e.g. "Traceback|CUDA out of memory|Killed")',
    },
    then: { type: 'string', description: 'a note to yourself, handed back in the message when the wait ends (what to do next)' },
  },
  required: ['host', 'kind', 'label'],
}

type Input = Record<string, unknown>

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined
}

function regexError(source: string): string | undefined {
  try {
    new RegExp(source)
    return undefined
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

/** The condition the input asks for, or why it can't be one. */
export function conditionOf(i: Input): RemoteWaitCondition | string {
  switch (i.kind) {
    case 'process_exits': {
      const pattern = str(i.pattern)
      const pid = typeof i.pid === 'number' && Number.isInteger(i.pid) && i.pid > 0 ? i.pid : undefined
      if (!pattern && pid === undefined) return 'process_exits needs `pattern` or `pid`.'
      if (pattern && pid !== undefined) return 'process_exits takes `pattern` or `pid`, not both.'
      if (pattern) {
        const bad = regexError(pattern)
        return bad ? `\`pattern\` is not a valid regex: ${bad}` : { kind: 'process_exits', pattern }
      }
      return { kind: 'process_exits', pid }
    }
    case 'file_exists': {
      const path = str(i.path)
      return path ? { kind: 'file_exists', path } : 'file_exists needs `path`.'
    }
    case 'log_matches': {
      const path = str(i.path)
      const regex = str(i.regex)
      if (!path || !regex) return 'log_matches needs `path` and `regex`.'
      const bad = regexError(regex)
      if (bad) return `\`regex\` is not a valid regex: ${bad}`
      return i.only_new === true ? { kind: 'log_matches', path, regex, only_new: true } : { kind: 'log_matches', path, regex }
    }
    case 'gpu_free': {
      const gpus = Array.isArray(i.gpus) ? i.gpus.filter((g): g is number => Number.isInteger(g) && (g as number) >= 0) : undefined
      const max = typeof i.max_memory_mb === 'number' && i.max_memory_mb >= 0 ? Math.round(i.max_memory_mb) : undefined
      return {
        kind: 'gpu_free',
        ...(gpus && gpus.length > 0 ? { gpus } : {}),
        ...(max !== undefined ? { max_memory_mb: max } : {}),
      }
    }
    case 'command_succeeds': {
      const command = str(i.command)
      return command ? { kind: 'command_succeeds', command } : 'command_succeeds needs `command`.'
    }
    case 'slurm_job': {
      const id = typeof i.job_id === 'number' ? String(i.job_id) : str(i.job_id)?.trim()
      if (!id || !/^\d+(_\d+)?$/.test(id)) return 'slurm_job needs `job_id`, a SLURM job id such as 48213 or 48213_7.'
      return { kind: 'slurm_job', job_id: id }
    }
    default:
      return `kind must be one of ${KINDS.join(', ')}.`
  }
}

/** The log the input asks to follow, or why it can't be one. */
export function logOf(i: Input, condition: RemoteWaitCondition): RemoteWaitLog | undefined | string {
  const path = str(i.log) ?? (condition.kind === 'log_matches' ? condition.path : undefined)
  const errorRegex = str(i.error_regex)
  if (errorRegex === undefined) return path ? { path } : undefined
  if (!path) return '`error_regex` needs `log`: the file to look for errors in.'
  const bad = regexError(errorRegex)
  return bad ? `\`error_regex\` is not a valid regex: ${bad}` : { path, error_regex: errorRegex }
}

async function check($: EngineInterface, w: RemoteWait): Promise<Verdict> {
  const offset = w.condition.kind === 'log_matches' ? (w.offset ?? (w.condition.only_new ? -1 : 0)) : 0
  const logOffset = w.logOffset ?? -1
  try {
    const answer = await $.process.run(argvFor(w.host), {
      stdin: script(w.condition, offset, w.log, logOffset),
      timeoutMs: CHECK_TIMEOUT_MS,
    })
    return judge(w.condition, answer, offset, w.log, logOffset)
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err)
    return { kind: 'no_answer', note: `the check did not finish: ${why.slice(0, 160)}`, isPermanent: false }
  }
}

/** A tool answer: the engine takes a plugin tool's result as text. */
function text(t: string) {
  return { result: t }
}

function at(hostTime: string | undefined): string {
  return hostTime ? ` (host clock ${hostTime})` : ''
}

/** What the followed log adds to a wait. */
function withLog(w: RemoteWait, seen: LogSeen | undefined): RemoteWait {
  if (!seen) return w
  const last = seen.isMissing ? `${w.log?.path ?? 'the log'} not there yet` : seen.tail[seen.tail.length - 1]
  return { ...w, ...(seen.offset !== undefined ? { logOffset: seen.offset } : {}), ...(last ? { logLast: last } : {}) }
}

/** The followed log's last lines, for a message that ends a wait. */
function tailText(w: RemoteWait, seen: LogSeen | undefined): string {
  if (!w.log || !seen) return ''
  if (seen.isMissing) return `\n${w.log.path} is not there.`
  if (seen.tail.length === 0) return `\n${w.log.path} is empty.`
  return `\nLast lines of ${w.log.path}:\n${seen.tail.map(l => `  ${l}`).join('\n')}`
}

/** What the band and wait_list say a wait is at. */
function stateOf(w: RemoteWait): string {
  if (w.logLast !== undefined && w.condition.kind === 'slurm_job') return `${w.lastNote ?? ''} · ${w.logLast}`
  if (w.logLast !== undefined && w.condition.kind !== 'log_matches') return w.logLast
  return w.lastNote ?? 'first check…'
}

/** Folds one check's verdict (not `met`) into the wait. */
function after(w: RemoteWait, v: Verdict, now: number): RemoteWait {
  // A job that names its own log (a SLURM job's output) is followed from the next check on.
  const named = !w.log && v.kind === 'not_yet' && v.followLog ? { log: { path: v.followLog } } : {}
  const base = withLog({ ...w, ...named, checks: w.checks + 1, lastCheckAt: now, nextAt: now + w.everyMs }, 'log' in v ? v.log : undefined)
  if (v.kind === 'not_yet') {
    return {
      ...base,
      lastNote: v.note || w.lastNote || 'no new line yet',
      offset: v.offset ?? w.offset,
      failingSince: undefined,
      failNote: undefined,
      isFailureNotified: false,
    }
  }
  if (v.kind === 'met' || v.kind === 'failed') return base
  return { ...base, failingSince: w.failingSince ?? now, failNote: v.note }
}

async function end($: EngineInterface, w: RemoteWait, message: string, title: string): Promise<void> {
  await update($, waits, list => list.filter(x => x.id !== w.id))
  await $.ui.notify(`${w.label}: ${title}`, { title: 'remote-wait' }).catch(() => undefined)
  await $.prompt.submit({ text: message })
}

const inflight = new Set<string>()

async function poll($: EngineInterface, id: string): Promise<void> {
  const w = (await read($, waits)).find(x => x.id === id)
  if (!w) return
  const before = await $.clock.now()
  const waited = (t: number) => duration(t - w.startedAt)
  const note = (x: RemoteWait) => (x.failNote ? `${x.failNote} (failing since ${waited(x.failingSince ?? before)} into the wait)` : x.lastNote ?? 'no check completed')
  if (before >= w.deadline) {
    await end(
      $,
      w,
      `⌛ "${w.label}" gave up on ${w.host} after ${waited(before)}: ${describe(w.condition)} never held.\n` +
        `Last check: ${note(w)}. (remote-wait ${w.id})${w.then ? `\nYour note from when you started it: ${w.then}` : ''}`,
      'gave up',
    )
    return
  }
  const v = await check($, w)
  const now = await $.clock.now()
  const current = (await read($, waits)).find(x => x.id === id)
  if (!current) return // cancelled while the check ran
  if (v.kind === 'met' || v.kind === 'failed') {
    const isDone = v.kind === 'met'
    await end(
      $,
      current,
      (isDone ? `✅ "${current.label}" is done on ${current.host}: ${v.detail}\n` : `❌ "${current.label}" failed on ${current.host}: ${v.detail}\n`) +
        `Seen${v.hostTime ? ` at host clock ${v.hostTime}` : ''} after ${waited(now)} of waiting, ${current.checks + 1} checks. (remote-wait ${current.id})` +
        tailText(current, v.log) +
        (current.then ? `\nYour note from when you started it: ${current.then}` : ''),
      isDone ? 'done' : 'error',
    )
    return
  }
  let alert: RemoteWait | undefined
  await update($, waits, list =>
    list.map(x => {
      if (x.id !== id) return x
      const next = after(x, v, now)
      if (next.failingSince !== undefined && !next.isFailureNotified && now - next.failingSince >= FAILING_ALERT_MS) {
        alert = { ...next, isFailureNotified: true }
        return alert
      }
      return next
    }),
  )
  if (alert) {
    const a = alert
    await $.ui.notify(`${a.label}: no usable answer from ${a.host} for ${duration(now - (a.failingSince ?? now))}`, { title: 'remote-wait' }).catch(() => undefined)
    await $.prompt.submit({
      text:
        `⚠ The checks of "${a.label}" on ${a.host} have failed for ${duration(now - (a.failingSince ?? now))}: ${a.failNote}\n` +
        `The wait goes on, and this is the only message about it until the wait ends; wait_cancel ${a.id} if it cannot work. (remote-wait ${a.id})`,
    })
  }
}

async function tick($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  for (const w of await read($, waits)) {
    if (inflight.has(w.id) || w.nextAt > now) continue
    inflight.add(w.id)
    void poll($, w.id)
      .catch(() => undefined)
      .finally(() => inflight.delete(w.id))
  }
}

async function start($: EngineInterface, i: Input) {
  const host = str(i.host)
  const label = str(i.label)?.slice(0, 60)
  if (!host) return { deny: '`host` is required: an ssh destination or "local".' }
  if (!label) return { deny: '`label` is required: a short name for the wait.' }
  if (host.startsWith('-')) return { deny: '`host` cannot start with "-".' }
  const condition = conditionOf(i)
  if (typeof condition === 'string') return { deny: condition }
  const log = logOf(i, condition)
  if (typeof log === 'string') return { deny: log }
  const every = Math.max(15, Math.min(3600, typeof i.every_seconds === 'number' ? Math.round(i.every_seconds) : 60))
  const hours = Math.max(0.05, Math.min(72, typeof i.timeout_hours === 'number' ? i.timeout_hours : 12))
  const now = await $.clock.now()
  const n = await update($, seq, x => x + 1)
  const w: RemoteWait = {
    id: `w${n}`,
    label,
    host,
    condition,
    ...(str(i.then) ? { then: str(i.then) } : {}),
    ...(log ? { log } : {}),
    everyMs: every * 1000,
    startedAt: now,
    deadline: now + hours * 3_600_000,
    nextAt: now,
    checks: 0,
  }
  const v = await check($, w)
  const then = await $.clock.now()
  if (v.kind === 'met') {
    const hint =
      condition.kind === 'process_exits' && condition.pattern
        ? ' If you expected that job to be running, the pattern matches no process now: check it.'
        : ''
    return text(`Not waiting: it already holds. On ${host}, ${v.detail}${at(v.hostTime)}.${hint}${tailText(w, v.log)}`)
  }
  if (v.kind === 'failed') return text(`Not waiting: ${v.detail}${at(v.hostTime)}.${tailText(w, v.log)}`)
  if (v.kind === 'no_answer' && v.isPermanent) {
    return text(`Not waiting: ${host} refused the check, and trying again will not help: ${v.note}`)
  }
  const first = after(w, v, then)
  await update($, waits, list => [...list, first])
  const now_ =
    v.kind === 'not_yet'
      ? `Now: ${stateOf(first)}${at(v.hostTime)}.`
      : v.kind === 'problem'
        ? `The first check could not judge: ${v.note}. The wait goes on; cancel it if that will not change.`
        : `The first check got no answer: ${v.note}. The wait goes on and reconnects at each check; cancel it if the host is wrong.`
  return text(
    `⏳ Waiting (${w.id}): ${describe(condition)} on ${host}, every ${every} s. ${now_}\n` +
      `This session gets a message when it happens, so end your turn now; no need to poll or sleep. ` +
      `It gives up after ${duration(hours * 3_600_000)}. wait_cancel stops it, wait_list shows every wait.`,
  )
}

function listText(list: RemoteWait[], now: number): string {
  if (list.length === 0) return 'No waits.'
  return list
    .map(w => {
      const state = w.failingSince !== undefined ? `failing for ${duration(now - w.failingSince)}: ${w.failNote}` : stateOf(w)
      return `${w.id} "${w.label}" on ${w.host}: ${describe(w.condition)}; ${duration(now - w.startedAt)} so far, ${w.checks} checks; ${state}`
    })
    .join('\n')
}

export const register: Register = (on, options) => {
  const defaultHost = typeof options.defaultHost === 'string' ? options.defaultHost : ''

  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'wait',
      title: 'Wait',
      description: WAIT_DESCRIPTION,
      inputSchema: WAIT_SCHEMA,
      isDeferred: false,
      isConcurrencySafe: true,
    })
    await $.tool.register({
      name: 'wait_cancel',
      title: 'Cancel wait',
      description: 'Cancel a wait started with the wait tool, by its id (w1, w2, ...).',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      isConcurrencySafe: true,
      searchHint: 'cancel stop remote wait',
    })
    await $.tool.register({
      name: 'wait_list',
      title: 'List waits',
      description: 'List the waits running in this session, with what their last check saw.',
      inputSchema: { type: 'object', properties: {} },
      isConcurrencySafe: true,
      searchHint: 'list remote waits status',
    })
    await $.command.register({
      name: 'wait',
      description: 'Wait for a job on a remote machine; Claude is woken when it ends',
      argumentHint: '<slurm|proc|log|file|gpu|cmd> … [on <host>] [-- note for Claude]',
    })
    await $.command.register({
      name: 'waits',
      description: 'List the running waits, or stop one: /waits cancel <id|all>',
      argumentHint: '[cancel <id|all>]',
      immediate: true,
    })
    $.clock.every(TICK_MS, () => {
      void tick($)
    })
    $.clock.every(1000, () => {
      void (async () => {
        if ((await read($, waits)).length === 0) return
        const t = await $.clock.now()
        await update($, clockNow, () => t)
      })()
    })
    return next(e)
  })

  on('tool.run', { tool: 'mcp__remote-wait__wait' }, async ($, e) => start($, e as unknown as Input)).catch(() => ({
    deny: 'remote-wait failed to start the wait (a fault in the mod); nothing is being watched.',
  }))

  on('tool.run', { tool: 'mcp__remote-wait__wait_cancel' }, async ($, e) => {
    const id = str((e as unknown as Input).id)
    const w = (await read($, waits)).find(x => x.id === id)
    if (!w) return text(`No wait ${id ?? ''}. ${listText(await read($, waits), await $.clock.now())}`)
    await update($, waits, list => list.filter(x => x.id !== w.id))
    return text(`Cancelled ${w.id} ("${w.label}").`)
  })

  on('tool.run', { tool: 'mcp__remote-wait__wait_list' }, async $ => text(listText(await read($, waits), await $.clock.now())))

  // /wait starts a wait without a model call; Claude is told, and woken when it ends.
  on('command.run', { command: 'wait' }, async ($, e) => {
    const args = e.args ?? ''
    const input = parseWait(args, defaultHost)
    if (typeof input === 'string') return { text: input }
    const r = await start($, input)
    const said = 'deny' in r ? `Not started: ${r.deny}` : r.result
    // The tool's answer speaks to Claude; the person gets its first line and how to follow the wait.
    const shown = said.startsWith('⏳') ? `${said.split('\n')[0]}\nClaude is woken when it happens. /waits lists the waits; /waits cancel <id> stops one.` : said
    return { text: shown, context: [`The person ran /wait ${args}. remote-wait answered:\n${said}`] }
  })

  on('command.run', { command: 'waits' }, async ($, e) => {
    const args = (e.args ?? '').trim()
    const [verb, id] = args === '' ? [] : args.split(/\s+/)
    const list = await read($, waits)
    if (verb === 'cancel') {
      const gone = id === 'all' ? list : list.filter(w => w.id === id)
      if (gone.length === 0) return { text: `No wait ${id ?? ''}. ${listText(list, await $.clock.now())}` }
      await update($, waits, l => l.filter(w => !gone.some(g => g.id === w.id)))
      const text = `Cancelled ${gone.map(w => `${w.id} ("${w.label}")`).join(', ')}.`
      return { text, context: [`The person ran /waits ${args}: ${text}`] }
    }
    if (verb) return { text: `/waits lists the waits; /waits cancel <id|all> stops them.` }
    return { text: list.length === 0 ? `No waits.\n\n${WAIT_USAGE}` : listText(list, await $.clock.now()), isTextDisplayOnly: true }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const list = await read($, waits)
    if (list.length === 0 || e.props.hasSurvey) return next(e)
    const now = Math.max(await read($, clockNow), await $.clock.now())
    const { Box, Button, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {list.map(w => {
          const failing = w.failingSince !== undefined
          const state = failing
            ? `no usable answer for ${duration(now - (w.failingSince ?? now))}: ${w.failNote}`
            : stateOf(w)
          const nextIn = Math.max(0, Math.ceil((w.nextAt - now) / 1000))
          return (
            <Box gap="sm">
              <Text color={failing ? 'warning' : 'success'}>{failing ? '⚠' : SPINNER[Math.floor(now / 1000) % SPINNER.length]}</Text>
              <Text bold>{w.label}</Text>
              <Text dimColor>{`${w.host} · ${duration(now - w.startedAt)}`}</Text>
              <Box flexGrow={1} flexShrink={1}>
                <Text color={failing ? 'warning' : undefined} wrap="truncate-end">
                  {state}
                </Text>
              </Box>
              <Text dimColor>{nextIn > 0 ? `next check ${nextIn} s` : 'checking…'}</Text>
              <Button key={`cancel-${w.id}`} label="Cancel" onPress={() => update($, waits, l => l.filter(x => x.id !== w.id))} />
            </Box>
          )
        })}
      </Box>
    )
  })
}
