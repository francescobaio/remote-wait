// What a check sends to the machine and how its answer is read.
// Pure functions: no `$`, so the tests can drive them directly.

import type { RemoteWaitCondition, RemoteWaitLog } from '../types'

export const MARK = '__RW__'

/** One shell word, quoted for a POSIX shell. */
export function quote(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`
}

/** A path for a POSIX shell, with a leading `~/` left to the shell's $HOME. */
export function quotePath(path: string): string {
  if (path === '~') return '"$HOME"'
  if (path.startsWith('~/')) return `"$HOME"/${quote(path.slice(2))}`
  return quote(path)
}

/** Largest piece of a log read in one check. */
export const LOG_CHUNK = 1_048_576

/** The end of a followed log read at each check, for its newest and last lines. */
export const TAIL_BYTES = 8192
/** Lines of a followed log handed back when the wait ends. */
export const TAIL_LINES = 20
/** Largest piece of a followed log scanned for errors in one check. */
export const SCAN_CHUNK = 262_144

/**
 * The part of a script that reads a followed log: its size, its last
 * TAIL_BYTES, and with an error regex the bytes from `logOffset` on (-1 starts
 * at the end: only lines written from now count). Every line is marked, and
 * each pipe is followed by a newline, so a log that does not end in one never
 * runs into the next mark.
 */
function logLines(log: RemoteWaitLog, logOffset: number): string[] {
  const lines = [
    `g=${quotePath(log.path)}`,
    `if [ -f "$g" ]; then`,
    `s=$(wc -c < "$g" | tr -d ' ')`,
    `echo "${MARK} lsize $s"`,
    `tail -c ${TAIL_BYTES} "$g" | tr '\r' '\n' | sed 's/^/${MARK} lt /'; echo`,
  ]
  if (log.error_regex !== undefined) {
    lines.push(
      `o=${Math.trunc(logOffset)}`,
      `if [ "$o" -lt 0 ]; then o=$s; elif [ "$s" -lt "$o" ]; then o=0; fi`,
      `n=$((s - o)); if [ "$n" -gt ${SCAN_CHUNK} ]; then n=${SCAN_CHUNK}; fi`,
      `echo "${MARK} lfrom $o $n"`,
      `if [ "$n" -gt 0 ]; then tail -c +$((o + 1)) "$g" | head -c "$n" | tr '\r' '\n' | sed 's/^/${MARK} ln /'; echo; fi`,
    )
  }
  lines.push(`else echo "${MARK} lsize -1"; fi`)
  return lines
}

/**
 * The script one check runs with `sh -s` on the machine. Every line it means
 * for us starts with MARK; anything else on stdout (login banners, warnings)
 * is ignored. The last line is `MARK end`, so a check whose answer lacks it
 * did not run to its end (the connection dropped, the shell died).
 *
 * `offset` is the log's byte offset already read; -1 asks only for its size.
 * `log` is a log followed beside the condition, read before it.
 */
export function script(condition: RemoteWaitCondition, offset = 0, log?: RemoteWaitLog, logOffset = -1): string {
  const lines = [`echo "${MARK} now $(date -u +%Y-%m-%dT%H:%M:%SZ)"`]
  if (log) lines.push(...logLines(log, logOffset))
  switch (condition.kind) {
    case 'process_exits':
      if (condition.pid !== undefined) {
        const pid = Math.trunc(condition.pid)
        lines.push(
          `a=$(ps -p ${pid} -o args= 2>/dev/null)`,
          `if [ -n "$a" ]; then echo "${MARK} alive 1"; printf '%s\\n' "$a" | sed 's/^/${MARK} proc ${pid} /'; else echo "${MARK} alive 0"; fi`,
        )
      } else {
        // The pattern is matched here, not on the machine: it never appears on
        // a command line there, so the check cannot find itself.
        lines.push(`echo "${MARK} self $$"`, `ps -eo pid=,ppid=,args= | sed 's/^ */${MARK} ps /'`)
      }
      break
    case 'file_exists':
      lines.push(`if [ -e ${quotePath(condition.path)} ]; then echo "${MARK} exists 1"; else echo "${MARK} exists 0"; fi`)
      break
    case 'log_matches':
      lines.push(
        `f=${quotePath(condition.path)}`,
        `if [ -f "$f" ]; then echo "${MARK} size $(wc -c < "$f" | tr -d ' ')"; else echo "${MARK} size -1"; fi`,
      )
      if (offset >= 0) {
        lines.push(`if [ -f "$f" ]; then echo "${MARK} data"; tail -c +${offset + 1} "$f" | head -c ${LOG_CHUNK}; printf '\\n'; fi`)
      }
      break
    case 'gpu_free':
      lines.push(
        `o=$(nvidia-smi --query-gpu=index,memory.used --format=csv,noheader,nounits 2>&1); r=$?`,
        `echo "${MARK} smi $r"`,
        `printf '%s\\n' "$o" | sed 's/^/${MARK} gpu /'`,
      )
      break
    case 'command_succeeds':
      lines.push(
        `o=$( (`,
        condition.command,
        `) 2>&1 </dev/null); r=$?`,
        `echo "${MARK} rc $r"`,
        `printf '%s\\n' "$o" | tail -n 15 | sed 's/^/${MARK} out /'`,
      )
      break
    case 'slurm_job':
      // scontrol knows a job until a few minutes after it ends (MinJobAge);
      // after that only sacct does, where accounting is on.
      lines.push(
        `j=${quote(condition.job_id)}`,
        `o=$(scontrol show job -o "$j" 2>&1); r=$?`,
        `echo "${MARK} src $r"`,
        `printf '%s\\n' "$o" | sed 's/^/${MARK} sc /'`,
        `if [ "$r" -ne 0 ]; then a=$(sacct -n -X -P -j "$j" -o JobID,State,ExitCode,Elapsed 2>&1); echo "${MARK} sar $?"; printf '%s\\n' "$a" | sed 's/^/${MARK} sa /'; fi`,
      )
      break
  }
  lines.push(`echo "${MARK} end"`)
  return `${lines.join('\n')}\n`
}

/** What a check saw of the followed log. */
export type LogSeen = {
  /** Its last lines, oldest first, at most TAIL_LINES. */
  tail: string[]
  /** The file is not there. */
  isMissing?: boolean
  /** Bytes scanned for errors so far. */
  offset?: number
  /** The first new line matching the error regex. */
  error?: string
}

/** What one check found. */
export type Verdict =
  /** The check ran to its end and the condition holds. */
  | { kind: 'met'; detail: string; hostTime?: string; log?: LogSeen }
  /** The check ran to its end and the condition does not hold yet. `followLog` is a log the job names (a SLURM job's output). */
  | { kind: 'not_yet'; note: string; hostTime?: string; offset?: number; log?: LogSeen; followLog?: string }
  /** The check ran but could not judge (a tool on the machine failed). */
  | { kind: 'problem'; note: string; hostTime?: string; log?: LogSeen }
  /** The job failed: a new line of the followed log matches its error regex, or a SLURM job ended badly. */
  | { kind: 'failed'; detail: string; hostTime?: string; log?: LogSeen }
  /** No complete answer: the connection or the shell failed. */
  | { kind: 'no_answer'; note: string; isPermanent: boolean }

/** Reasons ssh gives that waiting will not fix. */
const PERMANENT = /Could not resolve hostname|Permission denied|Host key verification failed|No such file or directory.*ssh|Bad configuration option|Unsupported option/i

function lastLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l !== '' && !/^(WARNING|NumPy|To increase the performance|Learn more)/i.test(l))
  return (lines[lines.length - 1] ?? '').slice(0, 200)
}

function cut(text: string, max = 300): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

const encoder = new TextEncoder()

/**
 * Reads a check's answer. `exitCode` and `stderr` are the local command's;
 * `offset`, `log` and `logOffset` are what the script was built with.
 */
export function judge(
  condition: RemoteWaitCondition,
  answer: { exitCode: number; stdout: string; stderr: string },
  offset = 0,
  log?: RemoteWaitLog,
  logOffset = -1,
): Verdict {
  const marked: [string, string][] = []
  let data: string | undefined
  const out = answer.stdout
  // The data mark at the start of a line: a log line quoting it is marked first.
  const dataLine = out.startsWith(`${MARK} data\n`) ? 0 : out.indexOf(`\n${MARK} data\n`)
  const dataAt = dataLine > 0 ? dataLine + 1 : dataLine
  const head = dataAt >= 0 ? out.slice(0, dataAt) : out
  for (const line of head.split('\n')) {
    if (!line.startsWith(`${MARK} `)) continue
    const rest = line.slice(MARK.length + 1)
    const space = rest.indexOf(' ')
    marked.push(space < 0 ? [rest, ''] : [rest.slice(0, space), rest.slice(space + 1)])
  }
  if (dataAt >= 0) {
    const body = out.slice(dataAt + MARK.length + 6)
    const endAt = body.lastIndexOf(`\n${MARK} end`)
    if (endAt >= 0) {
      data = body.slice(0, endAt)
      marked.push(['end', ''])
    }
  }
  if (!marked.some(([k]) => k === 'end')) {
    const why = lastLine(answer.stderr) || `exit ${answer.exitCode}, no answer`
    return { kind: 'no_answer', note: why, isPermanent: PERMANENT.test(answer.stderr) }
  }
  const get = (key: string) => marked.find(([k]) => k === key)?.[1]
  const all = (key: string) => marked.filter(([k]) => k === key).map(([, v]) => v)
  const v = judgeCondition(condition, get, all, data, offset)
  if (!log || v.kind === 'no_answer') return v
  const seen = seenLog(log, get, all, logOffset)
  if (seen.error !== undefined) {
    return { kind: 'failed', detail: `${log.path} has the line: ${cut(seen.error.trim(), 300)}`, hostTime: get('now'), log: seen }
  }
  return { ...v, log: seen }
}

/** What the answer shows of the followed log. */
function seenLog(log: RemoteWaitLog, get: (key: string) => string | undefined, all: (key: string) => string[], logOffset: number): LogSeen {
  const size = Number(get('lsize') ?? '-1')
  // A log that is not there yet: whatever it holds when it appears is new.
  if (size < 0) return { tail: [], isMissing: true, offset: Math.max(logOffset, 0) }
  // Past TAIL_BYTES the first piece is the end of a cut line.
  const pieces = size > TAIL_BYTES ? all('lt').slice(1) : all('lt')
  const tail = pieces
    .map(l => l.trimEnd())
    .filter(l => l.trim() !== '')
    .slice(-TAIL_LINES)
    .map(l => cut(l, 300))
  const seen: LogSeen = { tail }
  const from = get('lfrom')?.split(' ').map(Number)
  if (log.error_regex !== undefined && from && from.length === 2 && from.every(Number.isFinite)) {
    seen.offset = (from[0] ?? 0) + (from[1] ?? 0)
    const regex = new RegExp(log.error_regex)
    const hit = all('ln').find(l => regex.test(l))
    if (hit !== undefined) seen.error = hit
  }
  return seen
}

/** The condition's own verdict, from a complete answer. */
function judgeCondition(
  condition: RemoteWaitCondition,
  get: (key: string) => string | undefined,
  all: (key: string) => string[],
  data: string | undefined,
  offset: number,
): Verdict {
  const hostTime = get('now')
  switch (condition.kind) {
    case 'process_exits': {
      if (condition.pid !== undefined) {
        if (get('alive') === '0') return { kind: 'met', detail: `process ${condition.pid} has ended`, hostTime }
        const args = all('proc')[0]?.replace(/^\d+ /, '') ?? ''
        return { kind: 'not_yet', note: cut(`pid ${condition.pid} running: ${args}`, 120), hostTime }
      }
      const self = get('self') ?? ''
      const pattern = new RegExp(condition.pattern ?? '')
      const rows: { pid: string; ppid: string; args: string }[] = []
      for (const row of all('ps')) {
        const m = /^(\d+)\s+(\d+)\s+(.*)$/.exec(row)
        if (m) rows.push({ pid: m[1] ?? '', ppid: m[2] ?? '', args: m[3] ?? '' })
      }
      // The check's own shell, what it started, and every process above it
      // (whatever launched the check may carry the pattern in its arguments).
      const parent = new Map(rows.map(r => [r.pid, r.ppid]))
      const own = new Set<string>([self])
      for (let p = parent.get(self); p !== undefined && p !== '0' && !own.has(p); p = parent.get(p)) own.add(p)
      const running: string[] = []
      for (const r of rows) {
        if (own.has(r.pid) || r.ppid === self) continue
        if (pattern.test(r.args)) running.push(`${r.pid} ${r.args}`)
      }
      if (running.length === 0) return { kind: 'met', detail: `no process matches /${condition.pattern}/ any more`, hostTime }
      return {
        kind: 'not_yet',
        note: cut(running.length === 1 ? `running: ${running[0]}` : `${running.length} matching processes, one is ${running[0]}`, 120),
        hostTime,
      }
    }
    case 'file_exists':
      return get('exists') === '1'
        ? { kind: 'met', detail: `${condition.path} exists`, hostTime }
        : { kind: 'not_yet', note: `${condition.path} not there yet`, hostTime }
    case 'log_matches': {
      const size = Number(get('size') ?? '-1')
      if (size < 0) return { kind: 'not_yet', note: `${condition.path} not there yet`, hostTime, offset: 0 }
      if (offset < 0) return { kind: 'not_yet', note: 'watching new lines', hostTime, offset: size }
      if (size < offset) return { kind: 'not_yet', note: 'the log was replaced; reading it again', hostTime, offset: 0 }
      const text = data ?? ''
      // Progress bars rewrite their line with \r: each piece counts as a line.
      const lastBreak = Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r'))
      const whole = lastBreak >= 0 ? text.slice(0, lastBreak + 1) : ''
      const isFull = encoder.encode(text).length >= LOG_CHUNK
      // A line longer than a whole chunk is taken as it is, so reading moves on.
      const consumed = whole === '' && isFull ? text : whole
      const regex = new RegExp(condition.regex)
      for (const line of consumed.split(/[\r\n]/)) {
        if (regex.test(line)) return { kind: 'met', detail: `the log has the line: ${cut(line.trim(), 300)}`, hostTime }
      }
      // What the band shows: the newest line, as a progress sign. With no new
      // line since the last check the note is empty and the last one stays.
      const last = consumed
        .split(/[\r\n]/)
        .map(l => l.trim())
        .filter(l => l !== '')
        .pop()
      return {
        kind: 'not_yet',
        note: last ? `last line: ${cut(last, 100)}` : size === 0 ? 'the log is empty' : '',
        hostTime,
        offset: offset + encoder.encode(consumed).length,
      }
    }
    case 'gpu_free': {
      const smi = get('smi')
      const rows = all('gpu')
      if (smi !== '0') return { kind: 'problem', note: cut(`nvidia-smi failed: ${rows.join(' ').trim() || `exit ${smi}`}`, 160), hostTime }
      const limit = condition.max_memory_mb ?? 1000
      const used = new Map<number, number>()
      for (const row of rows) {
        const m = /^\s*(\d+)\s*,\s*(\d+)/.exec(row)
        if (m) used.set(Number(m[1]), Number(m[2]))
      }
      const wanted = condition.gpus && condition.gpus.length > 0 ? condition.gpus : [...used.keys()]
      const missing = wanted.filter(g => !used.has(g))
      if (wanted.length === 0 || missing.length > 0) {
        return { kind: 'problem', note: `no GPU ${missing.join(', ') || 'found'} in nvidia-smi`, hostTime }
      }
      const busy = wanted.filter(g => (used.get(g) ?? 0) > limit)
      const list = wanted.map(g => `GPU ${g} ${used.get(g)} MB`).join(', ')
      if (busy.length === 0) return { kind: 'met', detail: `free: ${list} (limit ${limit} MB)`, hostTime }
      return { kind: 'not_yet', note: `busy: ${busy.map(g => `GPU ${g} ${used.get(g)} MB`).join(', ')}`, hostTime }
    }
    case 'slurm_job':
      return judgeSlurm(condition.job_id, get, all, hostTime)
    case 'command_succeeds': {
      const rc = get('rc')
      const output = all('out').join('\n').trim()
      if (rc === '0') return { kind: 'met', detail: output ? `the command succeeded; its output ends:\n${cut(output, 1500)}` : 'the command succeeded', hostTime }
      return { kind: 'not_yet', note: cut(`exit ${rc}${output ? `: ${lastLine(output)}` : ''}`, 120), hostTime }
    }
  }
}

/** A SLURM job, or one task of an array, as scontrol or sacct reports it. */
type SlurmJob = { id: string; state: string; exit?: string; time?: string; reason?: string; node?: string; out?: string }

/** States a job does not leave by itself, apart from COMPLETED. */
const SLURM_BAD = new Set(['FAILED', 'CANCELLED', 'TIMEOUT', 'OUT_OF_MEMORY', 'NODE_FAIL', 'BOOT_FAIL', 'DEADLINE', 'PREEMPTED', 'REVOKED', 'SPECIAL_EXIT'])

/** One line of `scontrol show job -o`. */
function scontrolJob(line: string): SlurmJob | undefined {
  const field = (key: string) => new RegExp(`(?:^| )${key}=(\\S*)`).exec(line)?.[1]
  const id = field('JobId')
  const state = field('JobState')
  if (!id || !state) return undefined
  const arrayJob = field('ArrayJobId')
  const task = field('ArrayTaskId')
  return {
    id: arrayJob && task ? `${arrayJob}_${task}` : id,
    state,
    exit: field('ExitCode'),
    time: field('RunTime'),
    reason: field('Reason'),
    node: field('NodeList'),
    out: field('StdOut'),
  }
}

function judgeSlurm(jobId: string, get: (key: string) => string | undefined, all: (key: string) => string[], hostTime: string | undefined): Verdict {
  const fromScontrol = all('sc').map(scontrolJob).filter((j): j is SlurmJob => j !== undefined)
  if (fromScontrol.length > 0) return slurmVerdict(jobId, fromScontrol, hostTime)
  const said = lastLine(all('sc').join('\n'))
  if (get('src') === '127') return { kind: 'problem', note: cut(`scontrol not found: is SLURM on the PATH of a non-interactive shell? (${said})`, 160), hostTime }
  const fromSacct = all('sa')
    .map(l => l.split('|'))
    .filter(r => r.length >= 4 && /^\d/.test(r[0] ?? ''))
    .map(([id = '', state = '', exit, time]) => ({ id, state, exit, time }))
  if (get('sar') === '0' && fromSacct.length > 0) return slurmVerdict(jobId, fromSacct, hostTime)
  if (/invalid job id/i.test(said)) {
    const why = lastLine(all('sa').join('\n'))
    return {
      kind: 'met',
      detail: `job ${jobId} is no longer known to the scheduler; its final state is unknown${why ? ` (sacct: ${cut(why, 100)})` : ''}`,
      hostTime,
    }
  }
  return { kind: 'problem', note: cut(`scontrol failed: ${said || `exit ${get('src')}`}`, 160), hostTime }
}

function slurmVerdict(jobId: string, jobs: SlurmJob[], hostTime: string | undefined): Verdict {
  const stateOf = (j: SlurmJob) => j.state.split(/[ +]/)[0] ?? j.state
  const isOver = (j: SlurmJob) => stateOf(j) === 'COMPLETED' || SLURM_BAD.has(stateOf(j))
  const one = jobs.length === 1 ? jobs[0] : undefined
  const counts = () => {
    const n = new Map<string, number>()
    for (const j of jobs) n.set(stateOf(j), (n.get(stateOf(j)) ?? 0) + 1)
    return [...n].map(([state, k]) => `${k} ${state}`).join(', ')
  }
  const end = (j: SlurmJob) => `job ${j.id} ${stateOf(j)}${j.exit ? `, exit code ${j.exit}` : ''}${j.time ? `, run time ${j.time}` : ''}`
  if (jobs.every(isOver)) {
    const bad = jobs.filter(j => stateOf(j) !== 'COMPLETED')
    const detail = one ? end(one) : `job ${jobId}: ${counts()}${bad.length > 0 ? ` (${bad.slice(0, 5).map(j => j.id).join(', ')}${bad.length > 5 ? ', …' : ''})` : ''}`
    return bad.length === 0 ? { kind: 'met', detail, hostTime } : { kind: 'failed', detail, hostTime }
  }
  const out = one?.out && !one.out.includes('%') ? one.out : undefined
  const note = one
    ? `${stateOf(one)}${stateOf(one) === 'PENDING' && one.reason && one.reason !== 'None' ? ` (${one.reason})` : ''}` +
      `${stateOf(one) === 'RUNNING' && one.time ? ` ${one.time}` : ''}${stateOf(one) === 'RUNNING' && one.node && one.node !== '(null)' ? ` on ${one.node}` : ''}`
    : counts()
  return { kind: 'not_yet', note, hostTime, ...(out ? { followLog: out } : {}) }
}

/** "1 h 12 min", "4 min", "35 s". */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  return m % 60 === 0 ? `${h} h` : `${h} h ${m % 60} min`
}

/** The condition in a few words, for the band and the messages. */
export function describe(condition: RemoteWaitCondition): string {
  switch (condition.kind) {
    case 'process_exits':
      return condition.pid !== undefined ? `process ${condition.pid} ends` : `no process matches /${condition.pattern}/`
    case 'file_exists':
      return `${condition.path} exists`
    case 'log_matches':
      return `${condition.path} has a line matching /${condition.regex}/`
    case 'gpu_free':
      return `${condition.gpus?.length ? `GPU ${condition.gpus.join(', ')}` : 'every GPU'} under ${condition.max_memory_mb ?? 1000} MB`
    case 'command_succeeds':
      return `\`${cut(condition.command.replace(/\s+/g, ' '), 60)}\` succeeds`
    case 'slurm_job':
      return `SLURM job ${condition.job_id} ends`
  }
}

/** How a check reaches its host: ssh, one connection per check, never asking anything. */
export const SSH = [
  'ssh',
  '-T',
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=20',
  '-o', 'ServerAliveInterval=15',
  '-o', 'ServerAliveCountMax=2',
]

/** The command that runs a check's script on `host` (`local`: this machine). */
export function argvFor(host: string): string[] {
  return host === 'local' ? ['sh', '-s'] : [...SSH, host, 'sh -s']
}

/** A followed log's last lines, for a message that ends a wait. */
export function tailLines(path: string, seen: LogSeen | undefined): string {
  if (!seen) return ''
  if (seen.isMissing) return `\n${path} is not there.`
  if (seen.tail.length === 0) return `\n${path} is empty.`
  return `\nLast lines of ${path}:\n${seen.tail.map(l => `  ${l}`).join('\n')}`
}
