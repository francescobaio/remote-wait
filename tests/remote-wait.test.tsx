import { expect, mock, test } from 'claude-code/testing'

import { parseWait, words } from '../hooks/commands'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'

const MARK = '__RW__'
const T0 = 1_800_000_000_000

type Answer = { exitCode: number; stdout: string; stderr: string }

/** A reply of the machine: marked lines and the end mark. */
function ok(...lines: string[]): Answer {
  return { exitCode: 0, stdout: [`${MARK} now 2026-12-17T10:00:00Z`, ...lines, `${MARK} end`, ''].join('\n'), stderr: '' }
}
const dropped: Answer = { exitCode: 255, stdout: '', stderr: 'Connection closed by remote host\n' }

/**
 * The engine beneath the mod: a clock, a machine answering checks from a
 * list (the last answer repeats), and the prompts and notifications it sent.
 */
async function world($: Engine, on: On, answers: Answer[]) {
  const clock = mock.clock(on, { now: T0 })
  const prompts: string[] = []
  const scripts: string[] = []
  const argvs: string[][] = []
  on('tool.register', (_, e) => ({ value: { tool: `mcp__remote-wait__${e.name}` } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.notify', () => ({ value: { isSent: true, channel: 'client' } }))
  on('prompt.submit', (_, e) => {
    prompts.push(e.text)
    return { text: e.text }
  })
  on('process.run', (_, e) => {
    scripts.push(e.init?.stdin ?? '')
    argvs.push([...e.argv])
    const answer = answers.length > 1 ? answers.shift() : answers[0]
    return { value: { ...(answer ?? dropped), isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  return { clock, prompts, scripts, argvs }
}

async function wait($: Engine, input: Record<string, unknown>): Promise<string> {
  const r = await $.tool.call({ tool: 'mcp__remote-wait__wait', ...input })
  if ('deny' in r && r.deny) return `DENY ${r.deny}`
  // The engine checks a plugin tool's result against MCP's shape: text, or content blocks.
  expect(typeof r.result).toBe('string')
  return String(r.result)
}

test('a file that appears later wakes the session once, with the note', async ($, on) => {
  const w = await world($, on, [ok(`${MARK} exists 0`), ok(`${MARK} exists 0`), ok(`${MARK} exists 1`)])
  const started = await wait($, { host: 'gpu-box', kind: 'file_exists', path: '~/out/done.txt', label: 'E6', then: 'read the scores' })
  expect(started).toContain('⏳ Waiting (w1): ~/out/done.txt exists on gpu-box')
  expect(started).toContain('Now: ~/out/done.txt not there yet')
  expect(w.argvs[0]).toEqual(expect.arrayContaining(['ssh', 'BatchMode=yes', 'gpu-box', 'sh -s']))
  expect(w.scripts[0]).toContain(`[ -e "$HOME"/'out/done.txt' ]`)

  await w.clock.advance(60_000)
  expect(w.prompts).toHaveLength(0)
  await w.clock.advance(60_000)
  expect(w.prompts).toHaveLength(1)
  expect(w.prompts[0]).toContain('✅ "E6" is done on gpu-box: ~/out/done.txt exists\nSeen at host clock 2026-12-17T10:00:00Z after 2 min')
  expect(w.prompts[0]).toContain('Your note from when you started it: read the scores')

  await w.clock.advance(600_000)
  expect(w.prompts).toHaveLength(1)
  expect(await wait($, { host: 'x', kind: 'nope', label: 'y' })).toContain('kind must be one of')
})

test('a condition that already holds starts no wait, and says why', async ($, on) => {
  const w = await world($, on, [ok(`${MARK} self 10`, `${MARK} ps 10 1 sh -s`)])
  const said = await wait($, { host: 'local', kind: 'process_exits', pattern: 'train\\.py', label: 'training' })
  expect(said).toContain('Not waiting: it already holds')
  expect(said).toContain('the pattern matches no process now')
  expect(w.argvs[0]).toEqual(['sh', '-s'])
  await w.clock.advance(300_000)
  expect(w.scripts).toHaveLength(1)
})

test('the check never counts itself or what launched it', async ($, on) => {
  const w = await world($, on, [
    ok(`${MARK} self 30`, `${MARK} ps 1 0 init`, `${MARK} ps 20 1 bash -c wait for train.py`, `${MARK} ps 30 20 sh -s`, `${MARK} ps 31 30 ps -eo`, `${MARK} ps 40 1 python train.py --lr 3e-4`),
    ok(`${MARK} self 30`, `${MARK} ps 1 0 init`, `${MARK} ps 20 1 bash -c wait for train.py`, `${MARK} ps 30 20 sh -s`),
  ])
  expect(await wait($, { host: 'h', kind: 'process_exits', pattern: 'train\\.py', label: 'run' })).toContain('running: 40 python train.py --lr 3e-4')
  await w.clock.advance(60_000)
  expect(w.prompts[0]).toContain('no process matches /train\\.py/ any more')
})

test('a host that refuses for good starts no wait', async ($, on) => {
  const w = await world($, on, [{ exitCode: 255, stdout: '', stderr: 'ssh: Could not resolve hostname gpu-bx: nodename nor servname provided\n' }])
  expect(await wait($, { host: 'gpu-bx', kind: 'file_exists', path: '/x', label: 'typo' })).toContain('Not waiting: gpu-bx refused the check')
  await w.clock.advance(300_000)
  expect(w.scripts).toHaveLength(1)
})

test('a dropped connection is retried, and a long outage is reported once', async ($, on) => {
  const w = await world($, on, [ok(`${MARK} exists 0`), ...Array<Answer>(40).fill(dropped), ok(`${MARK} exists 1`)])
  await wait($, { host: 'vm', kind: 'file_exists', path: '/done', label: 'job' })
  await w.clock.advance(29 * 60_000)
  expect(w.prompts).toHaveLength(0)
  await w.clock.advance(3 * 60_000)
  expect(w.prompts).toHaveLength(1)
  expect(w.prompts[0]).toContain('⚠ The checks of "job" on vm have failed for 30 min: Connection closed by remote host')
  await w.clock.advance(10 * 60_000)
  expect(w.prompts).toHaveLength(2)
  expect(w.prompts[1]).toContain('✅ "job" is done on vm')
})

test('a wait gives up at its timeout and says what it last saw', async ($, on) => {
  const w = await world($, on, [ok(`${MARK} rc 1`, `${MARK} out still 3 jobs`)])
  await wait($, { host: 'vm', kind: 'command_succeeds', command: 'test $(ls out | wc -l) -ge 4', label: 'four outputs', timeout_hours: 1, every_seconds: 600 })
  expect(w.scripts[0]).toContain('test $(ls out | wc -l) -ge 4')
  await w.clock.advance(3_600_000 + 600_000)
  expect(w.prompts).toHaveLength(1)
  expect(w.prompts[0]).toContain('⌛ "four outputs" gave up on vm after 1 h')
  expect(w.prompts[0]).toContain('Last check: exit 1: still 3 jobs')
})

test('a log is read on from where the last check stopped', async ($, on) => {
  const data = (text: string, size: number): Answer => ({
    exitCode: 0,
    stdout: `${MARK} now t\n${MARK} size ${size}\n${MARK} data\n${text}\n${MARK} end\n`,
    stderr: '',
  })
  const w = await world($, on, [data('epoch 1\repoch 2\nhalf a li', 25), data('half a line\nRUN COMPLETE\n', 41)])
  expect(await wait($, { host: 'vm', kind: 'log_matches', path: 'run.log', regex: '^RUN COMPLETE$', label: 'train' })).toContain('Now: last line: epoch 2')
  await w.clock.advance(60_000)
  expect(w.scripts[1]).toContain('tail -c +17 "$f"')
  expect(w.prompts[0]).toContain('the log has the line: RUN COMPLETE')
})

test('the band shows each wait, and Cancel ends it', async ($, on) => {
  const w = await world($, on, [ok(`${MARK} exists 0`)])
  await wait($, { host: 'vm', kind: 'file_exists', path: '/done', label: 'E6 run' })
  const ui = await $.ui.mount({
    plugin: 'remote-wait',
    surface: 'terminal',
    component: 'AbovePrompt',
    requestId: 'band',
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 100, scroll: { offset: 0, bodyRows: 10 }, view: {} },
  })
  expect((await ui.find({ type: 'Text', text: /^E6 run$/ }))?.text).toBe('E6 run')
  await ui.press({ key: 'cancel-w1' })
  await w.clock.advance(600_000)
  expect(w.scripts).toHaveLength(1)
  expect(w.prompts).toHaveLength(0)
  await ui.unmount()
})

test('wait_cancel and wait_list', async ($, on) => {
  await world($, on, [ok(`${MARK} exists 0`)])
  await wait($, { host: 'vm', kind: 'file_exists', path: '/a', label: 'A' })
  const listed = await $.tool.call({ tool: 'mcp__remote-wait__wait_list' })
  expect(JSON.stringify(listed)).toContain('w1 \\"A\\" on vm: /a exists')
  const cancelled = await $.tool.call({ tool: 'mcp__remote-wait__wait_cancel', id: 'w1' })
  expect(JSON.stringify(cancelled)).toContain('Cancelled w1')
  expect(JSON.stringify(await $.tool.call({ tool: 'mcp__remote-wait__wait_list' }))).toContain('No waits.')
})

/** The followed log's part of an answer: its size, its last lines, the new lines scanned. */
function logPart(size: number, tail: string[], from?: [number, number], fresh: string[] = []): string[] {
  return [
    `${MARK} lsize ${size}`,
    ...tail.map(l => `${MARK} lt ${l}`),
    '',
    ...(from ? [`${MARK} lfrom ${from[0]} ${from[1]}`, ...fresh.map(l => `${MARK} ln ${l}`), ''] : []),
  ]
}
const running = [`${MARK} self 30`, `${MARK} ps 30 1 sh -s`, `${MARK} ps 40 1 python train.py`]

test("a job's log shows on the band, and its last lines come when the job ends", async ($, on) => {
  const w = await world($, on, [
    ok(...logPart(60, ['step 10 loss 2.1', 'step 20 loss 1.7']), ...running),
    ok(...logPart(90, ['step 20 loss 1.7', 'step 30 loss 1.2', 'saved model.pt']), `${MARK} self 30`, `${MARK} ps 30 1 sh -s`),
  ])
  const started = await wait($, { host: 'vm', kind: 'process_exits', pattern: 'train\\.py', log: '~/run.log', label: 'train', then: 'plot it' })
  expect(started).toContain('Now: step 20 loss 1.7')
  expect(w.scripts[0]).toContain(`g="$HOME"/'run.log'`)
  expect(w.scripts[0]).toContain('tail -c 8192 "$g"')
  expect(JSON.stringify(await $.tool.call({ tool: 'mcp__remote-wait__wait_list' }))).toContain('step 20 loss 1.7')
  await w.clock.advance(60_000)
  expect(w.prompts).toHaveLength(1)
  expect(w.prompts[0]).toContain('✅ "train" is done on vm: no process matches')
  expect(w.prompts[0]).toContain('Last lines of ~/run.log:\n  step 20 loss 1.7\n  step 30 loss 1.2\n  saved model.pt')
  expect(w.prompts[0]).toContain('Your note from when you started it: plot it')
})

test('a log that is not there yet is read from its start once it appears', async ($, on) => {
  const w = await world($, on, [
    ok(`${MARK} lsize -1`, ...running),
    ok(...logPart(120, ['epoch 1', 'Traceback (most recent call last):'], [0, 120], ['epoch 1', 'Traceback (most recent call last):']), ...running),
  ])
  const started = await wait($, { host: 'vm', kind: 'process_exits', pattern: 'train\\.py', log: 'run.log', error_regex: 'Traceback', label: 'train' })
  expect(started).toContain('⏳ Waiting (w1)')
  await w.clock.advance(60_000)
  // Everything in a log that appeared after the wait started is new.
  expect(w.scripts[1]).toMatch(/^o=0$/m)
  expect(w.prompts).toHaveLength(1)
  expect(w.prompts[0]).toContain('❌ "train" failed on vm: run.log has the line: Traceback (most recent call last):')
})

test('a new error line in the log ends the wait at once', async ($, on) => {
  const w = await world($, on, [
    ok(...logPart(500, ['Traceback (an old one)', 'epoch 1'], [500, 0]), ...running),
    ok(...logPart(620, ['epoch 1', 'Traceback (most recent call last):', 'RuntimeError: CUDA out of memory'], [500, 120], ['epoch 1', 'Traceback (most recent call last):', 'RuntimeError: CUDA out of memory']), ...running),
  ])
  const started = await wait($, { host: 'vm', kind: 'process_exits', pattern: 'train\\.py', log: 'run.log', error_regex: 'Traceback|out of memory', label: 'train' })
  expect(started).toContain('⏳ Waiting (w1)')
  expect(w.scripts[0]).toContain('o=-1')
  await w.clock.advance(60_000)
  expect(w.scripts[1]).toContain('o=500')
  expect(w.prompts).toHaveLength(1)
  expect(w.prompts[0]).toContain('❌ "train" failed on vm: run.log has the line: Traceback (most recent call last):')
  expect(w.prompts[0]).toContain('  RuntimeError: CUDA out of memory')
  await w.clock.advance(600_000)
  expect(w.scripts).toHaveLength(2)
  expect(await wait($, { host: 'vm', kind: 'file_exists', path: '/x', error_regex: 'Error', label: 'y' })).toContain('`error_regex` needs `log`')
})

test('a log line that quotes a mark is read as a log line', async ($, on) => {
  const answer: Answer = {
    exitCode: 0,
    stdout: [`${MARK} now t`, ...logPart(30, [`${MARK} data`, `${MARK} end`]), `${MARK} size 30`, `${MARK} data`, `${MARK} data`, `${MARK} end`, 'epoch 3', '', `${MARK} end`, ''].join('\n'),
    stderr: '',
  }
  await world($, on, [answer])
  const started = await wait($, { host: 'vm', kind: 'log_matches', path: 'run.log', regex: 'RUN COMPLETE', label: 'train' })
  expect(started).toContain('⏳ Waiting (w1)')
  expect(started).toContain('Now: last line: epoch 3')
})

/** A line of `scontrol show job -o`, as SLURM prints it. */
function sc(fields: Record<string, string>): string {
  const all = { JobId: '48213', JobName: 'train', UserId: 'me(1000)', JobState: 'RUNNING', Reason: 'None', ExitCode: '0:0', RunTime: '00:12:31', NodeList: 'gpu07', StdOut: '/home/me/slurm-48213.out', ...fields }
  return `${MARK} sc ${Object.entries(all).map(([k, v]) => `${k}=${v}`).join(' ')}`
}

test('a SLURM job is followed through the queue, with its output file, to COMPLETED', async ($, on) => {
  const w = await world($, on, [
    ok(`${MARK} src 0`, sc({ JobState: 'PENDING', Reason: 'Priority', RunTime: '00:00:00', NodeList: '(null)' })),
    ok(...logPart(40, ['epoch 1 loss 0.9']), `${MARK} src 0`, sc({})),
    ok(...logPart(80, ['epoch 1 loss 0.9', 'epoch 2 loss 0.5', 'done']), `${MARK} src 0`, sc({ JobState: 'COMPLETED', RunTime: '00:20:02' })),
  ])
  const started = await wait($, { host: 'cluster', kind: 'slurm_job', job_id: '48213', label: 'sweep' })
  expect(started).toContain('⏳ Waiting (w1): SLURM job 48213 ends on cluster')
  expect(started).toContain('Now: PENDING (Priority)')
  expect(w.scripts[0]).toContain(`j='48213'`)
  expect(w.scripts[0]).toContain('scontrol show job -o "$j"')
  await w.clock.advance(60_000)
  expect(w.scripts[1]).toContain(`g='/home/me/slurm-48213.out'`)
  expect(JSON.stringify(await $.tool.call({ tool: 'mcp__remote-wait__wait_list' }))).toContain('RUNNING 00:12:31 on gpu07 · epoch 1 loss 0.9')
  await w.clock.advance(60_000)
  expect(w.prompts).toHaveLength(1)
  expect(w.prompts[0]).toContain('✅ "sweep" is done on cluster: job 48213 COMPLETED, exit code 0:0, run time 00:20:02')
  expect(w.prompts[0]).toContain('Last lines of /home/me/slurm-48213.out:\n  epoch 1 loss 0.9\n  epoch 2 loss 0.5\n  done')
})

test('a SLURM job that ends badly wakes the session as failed', async ($, on) => {
  const w = await world($, on, [ok(`${MARK} src 0`, sc({})), ok(`${MARK} src 0`, sc({ JobState: 'OUT_OF_MEMORY', ExitCode: '0:125' }))])
  await wait($, { host: 'cluster', kind: 'slurm_job', job_id: '48213', label: 'big run' })
  await w.clock.advance(60_000)
  expect(w.prompts[0]).toContain('❌ "big run" failed on cluster: job 48213 OUT_OF_MEMORY, exit code 0:125')
})

test('a SLURM job the controller has forgotten is read from sacct, or said to be unknown', async ($, on) => {
  const forgot = [`${MARK} src 1`, `${MARK} sc slurm_load_jobs error: Invalid job id specified`]
  const w = await world($, on, [
    ok(...forgot, `${MARK} sar 0`, `${MARK} sa 48213|CANCELLED by 1000|0:15|00:03:10`),
    ok(...forgot, `${MARK} sar 1`, `${MARK} sa Slurm accounting storage is disabled`),
    ok(`${MARK} src 127`, `${MARK} sc sh: 1: scontrol: not found`),
  ])
  expect(await wait($, { host: 'c', kind: 'slurm_job', job_id: '48213', label: 'a' })).toContain('Not waiting: job 48213 CANCELLED, exit code 0:15')
  expect(await wait($, { host: 'c', kind: 'slurm_job', job_id: '48213', label: 'b' })).toContain(
    'it already holds. On c, job 48213 is no longer known to the scheduler; its final state is unknown (sacct: Slurm accounting storage is disabled)',
  )
  expect(await wait($, { host: 'c', kind: 'slurm_job', job_id: '48213', label: 'c' })).toContain('could not judge: scontrol not found')
  expect(await wait($, { host: 'c', kind: 'slurm_job', job_id: '48213; rm -rf ~', label: 'd' })).toContain('a SLURM job id such as 48213')
})

test('a SLURM array is done when every task is, and names the tasks that failed', async ($, on) => {
  const task = (t: string, state: string) => sc({ JobId: `5${t}`, ArrayJobId: '500', ArrayTaskId: t, JobState: state })
  const w = await world($, on, [
    ok(`${MARK} src 0`, task('1', 'COMPLETED'), task('2', 'RUNNING'), task('3', 'PENDING')),
    ok(`${MARK} src 0`, task('1', 'COMPLETED'), task('2', 'TIMEOUT'), task('3', 'COMPLETED')),
  ])
  expect(await wait($, { host: 'c', kind: 'slurm_job', job_id: '500', label: 'array' })).toContain('Now: 1 COMPLETED, 1 RUNNING, 1 PENDING')
  await w.clock.advance(60_000)
  expect(w.prompts[0]).toContain('❌ "array" failed on c: job 500: 2 COMPLETED, 1 TIMEOUT (500_2)')
})

test('/wait reads a command line into a wait', () => {
  expect(words(`log ~/run.log "RUN COMPLETE" on gpu-box`)).toEqual(['log', '~/run.log', 'RUN COMPLETE', 'on', 'gpu-box'])
  expect(parseWait('slurm 48213 on cluster -- plot the loss', '')).toMatchObject({ host: 'cluster', kind: 'slurm_job', job_id: '48213', label: 'SLURM 48213', then: 'plot the loss' })
  expect(parseWait('proc train.py --log ~/run.log --error Traceback', 'gpu-box')).toMatchObject({
    host: 'gpu-box',
    kind: 'process_exits',
    pattern: 'train\\.py',
    log: '~/run.log',
    error_regex: 'Traceback',
  })
  expect(parseWait('proc 4242 on vm', '')).toMatchObject({ kind: 'process_exits', pid: 4242, label: 'pid 4242' })
  expect(parseWait(`log ~/run.log "loss: 0.1 (best)" on vm`, '')).toMatchObject({ regex: 'loss: 0\\.1 \\(best\\)', label: 'run.log: loss: 0.1 (best)' })
  expect(parseWait('gpu 0 1 on lab --every 30 --label free', '')).toMatchObject({ kind: 'gpu_free', gpus: [0, 1], every_seconds: 30, label: 'free' })
  expect(parseWait(`cmd "test -e ~/done" on vm`, '')).toMatchObject({ kind: 'command_succeeds', command: 'test -e ~/done' })
  expect(parseWait('file ~/out/m.json on vm', '')).toMatchObject({ kind: 'file_exists', path: '~/out/m.json', label: 'm.json' })
  expect(parseWait('slurm 48213', '')).toContain('On which machine?')
  expect(parseWait('train', 'vm')).toContain('What should I wait for?')
  expect(parseWait('log ~/run.log', 'vm')).toContain('a path and the text')
  expect(parseWait('gpu --every', 'vm')).toContain('--every needs a value')
})

/** A slash command as the person types it at the prompt. */
function typed($: Engine, command: string, args = '') {
  return $.command.run({ command, args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } })
}

test('/wait starts a wait with no model call, and /waits lists and cancels', { options: { defaultHost: 'cluster' } }, async ($, on) => {
  const w = await world($, on, [ok(`${MARK} src 0`, sc({}))])
  const started = await typed($, 'wait', '48213 -- tell me')
  expect(started.text).toContain('What should I wait for?')
  const run = await typed($, 'wait', 'slurm 48213 -- summarise it')
  expect(run.text).toContain('⏳ Waiting (w1): SLURM job 48213 ends on cluster')
  expect(run.text).toContain('Claude is woken when it happens.')
  expect(run.text).not.toContain('end your turn')
  expect(run.context?.[0]).toContain('The person ran /wait slurm 48213 -- summarise it')
  expect(w.argvs[0]).toEqual(expect.arrayContaining(['ssh', 'cluster', 'sh -s']))
  expect((await typed($, 'waits')).text).toContain('w1 "SLURM 48213" on cluster')
  expect((await typed($, 'waits', 'cancel w1')).text).toContain('Cancelled w1 ("SLURM 48213")')
  expect((await typed($, 'waits')).text).toContain('No waits.')
  await w.clock.advance(600_000)
  expect(w.scripts).toHaveLength(1)
})
