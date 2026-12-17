// What a check sends to the machine and how its answer is read.
// Pure functions: no `$`, so the tests can drive them directly.

import type { RemoteWaitCondition } from '../types'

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

/**
 * The script one check runs with `sh -s` on the machine. Every line it means
 * for us starts with MARK; anything else on stdout (login banners, warnings)
 * is ignored. The last line is `MARK end`, so a check whose answer lacks it
 * did not run to its end (the connection dropped, the shell died).
 *
 * `offset` is the log's byte offset already read; -1 asks only for its size.
 */
export function script(condition: RemoteWaitCondition, offset = 0): string {
  const lines = [`echo "${MARK} now $(date -u +%Y-%m-%dT%H:%M:%SZ)"`]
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
  }
  lines.push(`echo "${MARK} end"`)
  return `${lines.join('\n')}\n`
}

/** What one check found. */
export type Verdict =
  /** The check ran to its end and the condition holds. */
  | { kind: 'met'; detail: string; hostTime?: string }
  /** The check ran to its end and the condition does not hold yet. */
  | { kind: 'not_yet'; note: string; hostTime?: string; offset?: number }
  /** The check ran but could not judge (a tool on the machine failed). */
  | { kind: 'problem'; note: string; hostTime?: string }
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
 * `offset` is the log offset the script was built with.
 */
export function judge(
  condition: RemoteWaitCondition,
  answer: { exitCode: number; stdout: string; stderr: string },
  offset = 0,
): Verdict {
  const marked: [string, string][] = []
  let data: string | undefined
  const out = answer.stdout
  const dataAt = out.indexOf(`${MARK} data\n`)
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
    case 'command_succeeds': {
      const rc = get('rc')
      const output = all('out').join('\n').trim()
      if (rc === '0') return { kind: 'met', detail: output ? `the command succeeded; its output ends:\n${cut(output, 1500)}` : 'the command succeeded', hostTime }
      return { kind: 'not_yet', note: cut(`exit ${rc}${output ? `: ${lastLine(output)}` : ''}`, 120), hostTime }
    }
  }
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
  }
}
