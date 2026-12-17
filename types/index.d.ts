export type RemoteWaitCondition =
  | { kind: 'process_exits'; pattern?: string; pid?: number }
  | { kind: 'file_exists'; path: string }
  | { kind: 'log_matches'; path: string; regex: string; only_new?: boolean }
  | { kind: 'gpu_free'; gpus?: number[]; max_memory_mb?: number }
  | { kind: 'command_succeeds'; command: string }
  | { kind: 'slurm_job'; job_id: string }

/**
 * A log the wait follows beside its condition: its newest line is shown while
 * waiting, its last lines come with the message, and with `error_regex` a new
 * line matching it ends the wait as failed.
 */
export type RemoteWaitLog = { path: string; error_regex?: string }

export type RemoteWait = {
  id: string
  label: string
  /** An ssh destination, or `local` for this machine. */
  host: string
  condition: RemoteWaitCondition
  /** The note Claude left for itself, handed back when the wait ends. */
  then?: string
  everyMs: number
  startedAt: number
  deadline: number
  nextAt: number
  checks: number
  lastCheckAt?: number
  /** What the last complete check saw. */
  lastNote?: string
  /** Since when checks have got no answer, or could not judge. */
  failingSince?: number
  failNote?: string
  /** Whether the person was told the machine stopped answering. */
  isFailureNotified?: boolean
  /** Bytes of the log already read (log_matches). */
  offset?: number
  log?: RemoteWaitLog
  /** Bytes of `log` already scanned for `error_regex`. */
  logOffset?: number
  /** The newest line of `log` at the last check. */
  logLast?: string
}

declare module 'claude-code' {
  interface PluginState {
    'remote-wait': { waits: RemoteWait[]; seq: number; now: number }
  }
}
