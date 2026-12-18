#!/usr/bin/env node
// The remote-wait command: main() with the real world.

import { spawn } from 'node:child_process'
import { homedir } from 'node:os'

import { main, type Answer } from './remote-wait.ts'

const CHECK_TIMEOUT_MS = 120_000

function run(argv: string[], stdin: string): Promise<Answer> {
  return new Promise(resolve => {
    const child = spawn(argv[0] ?? 'sh', argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), CHECK_TIMEOUT_MS)
    child.stdout.on('data', d => (stdout += d))
    child.stderr.on('data', d => (stderr += d))
    child.on('error', err => {
      clearTimeout(timer)
      resolve({ exitCode: 127, stdout, stderr: `${stderr}${err.message}\n` })
    })
    child.on('close', code => {
      clearTimeout(timer)
      resolve({ exitCode: code ?? 1, stdout, stderr })
    })
    child.stdin.on('error', () => undefined)
    child.stdin.end(stdin)
  })
}

const code = await main(process.argv.slice(2), {
  run,
  now: () => Date.now(),
  sleep: ms => new Promise(r => setTimeout(r, ms)),
  print: line => console.log(line),
  home: homedir(),
  defaultHost: process.env.REMOTE_WAIT_HOST ?? '',
})
process.exit(code)
