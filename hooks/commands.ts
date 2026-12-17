// The /wait command line, read into the wait tool's input.
// Pure functions: no `$`, so the tests can drive them directly.

/** What /wait takes, as the help and the errors show it. */
export const WAIT_USAGE = [
  '/wait slurm <job id> [on <host>]',
  '/wait proc <name or pid> [on <host>]',
  '/wait log <path> <text> [on <host>]',
  '/wait file <path> [on <host>]',
  '/wait gpu [<index> ...] [on <host>]',
  '/wait cmd <command> [on <host>]',
  'Options: --log <path> (the job log to follow), --error <regex> (wake at once on a matching log line), --every <seconds>, --label <name>.',
  'Anything after a lone -- is a note for Claude, read when the wait ends: what to do next.',
].join('\n')

const WHATS = ['slurm', 'proc', 'log', 'file', 'gpu', 'cmd'] as const

/** Words, with "double" or 'single' quotes keeping spaces. */
export function words(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3] ?? '')
  return out
}

/** A text matched as it is, as a regular expression. */
export function literal(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function base(path: string): string {
  return path.split('/').filter(Boolean).pop() ?? path
}

/**
 * The wait tool's input that `/wait <args>` asks for, or what is wrong with it.
 * `defaultHost` stands in for a missing `on <host>`.
 */
export function parseWait(args: string, defaultHost: string): Record<string, unknown> | string {
  const at = args.search(/(^|\s)--(\s|$)/)
  const note = at >= 0 ? args.slice(at).replace(/^\s*--/, '').trim() : ''
  const all = words(at >= 0 ? args.slice(0, at) : args)
  const options: Record<string, string> = {}
  const rest: string[] = []
  for (let i = 0; i < all.length; i++) {
    const word = all[i] ?? ''
    const flag = /^--(log|error|every|label)$/.exec(word)?.[1]
    if (flag) {
      const value = all[i + 1]
      if (value === undefined) return `--${flag} needs a value.`
      options[flag] = value
      i++
    } else rest.push(word)
  }
  let host = defaultHost.trim()
  if (rest.length >= 2 && rest[rest.length - 2] === 'on') {
    host = rest[rest.length - 1] ?? ''
    rest.splice(-2)
  }
  const [what, ...target] = rest
  if (!what || !(WHATS as readonly string[]).includes(what)) return `What should I wait for?\n${WAIT_USAGE}`
  if (!host) return `On which machine? Add "on <host>" (an ssh destination, or local), or set a default host in /config.\n${WAIT_USAGE}`

  let input: Record<string, unknown>
  let label: string
  switch (what) {
    case 'slurm': {
      if (target.length !== 1) return `/wait slurm takes one job id, such as 48213.`
      input = { kind: 'slurm_job', job_id: target[0] }
      label = `SLURM ${target[0]}`
      break
    }
    case 'proc': {
      if (target.length !== 1) return `/wait proc takes one process name or pid (quote a name with spaces).`
      const t = target[0] ?? ''
      input = /^\d+$/.test(t) ? { kind: 'process_exits', pid: Number(t) } : { kind: 'process_exits', pattern: literal(t) }
      label = /^\d+$/.test(t) ? `pid ${t}` : t
      break
    }
    case 'log': {
      if (target.length !== 2) return `/wait log takes a path and the text to wait for (quote a text with spaces).`
      const [path = '', text = ''] = target
      input = { kind: 'log_matches', path, regex: literal(text) }
      label = `${base(path)}: ${text}`
      break
    }
    case 'file': {
      if (target.length !== 1) return `/wait file takes one path.`
      input = { kind: 'file_exists', path: target[0] }
      label = base(target[0] ?? '')
      break
    }
    case 'gpu': {
      if (!target.every(t => /^\d+$/.test(t))) return `/wait gpu takes GPU indices, such as 0 1, or none for every GPU.`
      input = { kind: 'gpu_free', ...(target.length > 0 ? { gpus: target.map(Number) } : {}) }
      label = target.length > 0 ? `GPU ${target.join(', ')} free` : 'GPUs free'
      break
    }
    default: {
      if (target.length === 0) return `/wait cmd takes a command (quote it).`
      const command = target.join(' ')
      input = { kind: 'command_succeeds', command }
      label = command.length > 30 ? `${command.slice(0, 29)}…` : command
    }
  }
  if (options.every !== undefined && !/^\d+$/.test(options.every)) return '--every takes a number of seconds.'
  return {
    host,
    ...input,
    label: options.label ?? label,
    ...(options.log !== undefined ? { log: options.log } : {}),
    ...(options.error !== undefined ? { error_regex: options.error } : {}),
    ...(options.every !== undefined ? { every_seconds: Number(options.every) } : {}),
    then: note || 'The person started this wait with /wait. Tell them what happened, briefly, with what the message shows.',
  }
}
