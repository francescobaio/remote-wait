import { expect, test } from 'claude-code/testing'

import { CANNOT_CHECK, DONE, FAILED, GAVE_UP, joinArgs, main, type Answer } from '../cli/remote-wait.ts'

const MARK = '__RW__'
const T0 = 1_800_000_000_000

function ok(...lines: string[]): Answer {
  return { exitCode: 0, stdout: [`${MARK} now 2026-12-17T10:00:00Z`, ...lines, `${MARK} end`, ''].join('\n'), stderr: '' }
}
const dropped: Answer = { exitCode: 255, stdout: '', stderr: 'Connection closed by remote host\n' }
const running = [`${MARK} self 30`, `${MARK} ps 30 1 sh -s`, `${MARK} ps 4242 1 python train.py`]
const gone = [`${MARK} self 30`, `${MARK} ps 30 1 sh -s`]

function logPart(size: number, tail: string[], from?: [number, number], fresh: string[] = []): string[] {
  return [
    `${MARK} lsize ${size}`,
    ...tail.map(l => `${MARK} lt ${l}`),
    '',
    ...(from ? [`${MARK} lfrom ${from[0]} ${from[1]}`, ...fresh.map(l => `${MARK} ln ${l}`), ''] : []),
  ]
}

/** A host answering from a list (the last answer repeats), a clock moved by sleep, and what was printed. */
function world(answers: Answer[]) {
  let now = T0
  const out: string[] = []
  const argvs: string[][] = []
  const scripts: string[] = []
  return {
    out,
    argvs,
    scripts,
    w: {
      run: async (argv: string[], stdin: string) => {
        argvs.push(argv)
        scripts.push(stdin)
        return (answers.length > 1 ? answers.shift() : answers[0]) ?? dropped
      },
      now: () => now,
      sleep: async (ms: number) => {
        now += ms
      },
      print: (line: string) => out.push(line),
      home: '/Users/me',
      defaultHost: '',
    },
  }
}

test('a process that ends gives exit 0, the last log lines and the note', async () => {
  const h = world([ok(...logPart(40, ['epoch 1'], [0, 0]), ...running), ok(...logPart(80, ['epoch 1', 'saved model.pt'], [40, 40], ['saved model.pt']), ...gone)])
  const code = await main(['proc', 'train.py', 'on', 'gpu-box', '--log', 'run.log', '--error', 'Traceback', '--', 'plot', 'it'], h.w)
  expect(code).toBe(DONE)
  expect(h.argvs[0]).toEqual(expect.arrayContaining(['ssh', 'BatchMode=yes', 'gpu-box', 'sh -s']))
  const last = h.out.at(-1) ?? ''
  expect(last).toContain('DONE: "train.py" on gpu-box: no process matches')
  expect(last).toContain('Last lines of run.log:\n  epoch 1\n  saved model.pt')
  expect(last).toContain('Note from when it started: plot it')
})

test('an error line in the log gives exit 1 at once', async () => {
  const h = world([
    ok(...logPart(40, ['epoch 1'], [40, 0]), ...running),
    ok(...logPart(120, ['epoch 1', 'torch.OutOfMemoryError: CUDA out of memory.'], [40, 80], ['torch.OutOfMemoryError: CUDA out of memory.']), ...running),
  ])
  const code = await main(['proc', 'train.py', 'on', 'gpu-box', '--log', 'run.log', '--error', 'Traceback|out of memory'], h.w)
  expect(code).toBe(FAILED)
  expect(h.out.at(-1)).toContain('FAILED: "train.py" on gpu-box: run.log has the line: torch.OutOfMemoryError: CUDA out of memory.')
  expect(h.scripts[1]).toMatch(/^o=40$/m)
})

test('a job that had already crashed when the wait started is a failure', async () => {
  const h = world([ok(...logPart(90, ['epoch 3', 'Traceback (most recent call last):', 'torch.OutOfMemoryError: CUDA out of memory.'], [90, 0]), ...gone)])
  const code = await main(['proc', 'train.py', 'on', 'gpu-box', '--log', 'run.log', '--error', 'Traceback|out of memory'], h.w)
  expect(code).toBe(FAILED)
  expect(h.out.at(-1)).toContain('the end of run.log has the line: torch.OutOfMemoryError: CUDA out of memory.')
})

test('a path the local shell expanded is read under the remote home again', async () => {
  const h = world([ok(`${MARK} exists 1`)])
  const code = await main(['file', '/Users/me/out/done.txt', 'on', 'gpu-box'], h.w)
  expect(code).toBe(DONE)
  expect(h.out[0]).toContain('reading /Users/me/out/done.txt as ~/out/done.txt on gpu-box')
  expect(h.scripts[0]).toContain(`"$HOME"/'out/done.txt'`)
})

test('the local host keeps local paths as they are', async () => {
  const h = world([ok(`${MARK} exists 1`)])
  expect(await main(['file', '/Users/me/out/done.txt', 'on', 'local'], h.w)).toBe(DONE)
  expect(h.argvs[0]).toEqual(['sh', '-s'])
  expect(h.scripts[0]).toContain(`'/Users/me/out/done.txt'`)
})

test('"done" says so when the followed log was never found', async () => {
  const h = world([ok(`${MARK} lsize -1`, ...running), ok(`${MARK} lsize -1`, ...gone)])
  expect(await main(['proc', 'train.py', 'on', 'gpu-box', '--log', 'wrong.log', '--error', 'Traceback'], h.w)).toBe(DONE)
  expect(h.out.at(-1)).toContain('The log wrong.log was never found on gpu-box')
})

test('a dropped connection is retried; a refusal for good gives exit 3', async () => {
  const h = world([ok(...running), dropped, ok(...gone)])
  expect(await main(['proc', 'train.py', 'on', 'gpu-box'], h.w)).toBe(DONE)
  expect(h.out.some(l => l.includes('still trying'))).toBe(true)

  const refused = world([{ exitCode: 255, stdout: '', stderr: 'Permission denied (publickey).\n' }])
  expect(await main(['proc', 'train.py', 'on', 'gpu-box'], refused.w)).toBe(CANNOT_CHECK)
  expect(refused.out.at(-1)).toContain('CANNOT CHECK')
})

test('a wait gives up at its time limit with exit 2', async () => {
  const h = world([ok(...running)])
  expect(await main(['proc', 'train.py', 'on', 'gpu-box', '--hours', '1'], h.w)).toBe(GAVE_UP)
  expect(h.out.at(-1)).toContain('GAVE UP: "train.py" on gpu-box')
  expect(h.argvs.length).toBe(61) // at minute 0 and every minute to 60
})

test('bad input gives exit 3 and says why', async () => {
  const h = world([])
  expect(await main(['proc', 'train.py'], h.w)).toBe(CANNOT_CHECK)
  expect(h.out.join('\n')).toContain('on <host>')
  expect(await main(['proc', 'train.py', 'on', 'gpu-box', '--hours', '100'], h.w)).toBe(CANNOT_CHECK)
  expect(h.argvs.length).toBe(0)
})

test('words with spaces reach /wait as one word', () => {
  expect(joinArgs(['log', 'run.log', 'RUN COMPLETE', 'on', 'vm'])).toBe("log run.log 'RUN COMPLETE' on vm")
  expect(joinArgs(['cmd', "test -f 'x'", 'on', 'vm'])).toBe(`cmd "test -f 'x'" on vm`)
})
