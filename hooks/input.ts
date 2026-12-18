// What the wait tool and /wait are given, read into a condition and a log to follow.
// Plain functions, shared by the mod and the remote-wait command.

import type { RemoteWaitCondition, RemoteWaitLog } from '../types'

export const KINDS = ['process_exits', 'file_exists', 'log_matches', 'gpu_free', 'command_succeeds', 'slurm_job'] as const

export type Input = Record<string, unknown>

export function str(v: unknown): string | undefined {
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
