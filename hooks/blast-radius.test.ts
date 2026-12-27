// SPDX-License-Identifier: Apache-2.0
import { expect, test } from 'claude-code/testing'

import { classify, measure, measurePush } from './blast-radius.mjs'

const REMOTE = 'a'.repeat(40)
const LOCAL = 'b'.repeat(40)

// Stands in for git: `main` is behind origin/main by one commit.
function fakeGit() {
  const calls: string[][] = []
  const known: Record<string, string> = {
    'refs/remotes/origin/main^{commit}': REMOTE,
    'refs/remotes/origin/same^{commit}': LOCAL,
    'main^{commit}': LOCAL,
    'same^{commit}': LOCAL,
    'HEAD^{commit}': LOCAL,
  }
  const run = async (argv: string[]) => {
    calls.push(argv)
    const last = argv[argv.length - 1] ?? ''
    if (argv.includes('--abbrev-ref')) return { exitCode: 0, stdout: 'main\n', stderr: '' }
    if (argv[1] === 'rev-parse') {
      const hash = known[last]
      return { exitCode: hash ? 0 : 1, stdout: hash ? `${hash}\n` : '', stderr: '' }
    }
    return { exitCode: 0, stdout: last === `${LOCAL}..${REMOTE}` ? 'abc1234 lost work\n' : '', stderr: '' }
  }
  return { calls, $: { process: { run } } as any }
}

const push = async (...args: string[]) => {
  const { calls, $ } = fakeGit()
  return { calls, report: await measurePush($, { args }, '/repo') }
}

test('a plain force push lists the dropped commits', async () => {
  for (const args of [['--force'], ['--force', 'origin', 'main'], ['origin', '+HEAD:main'], ['-f', '-o', 'x', 'origin', 'HEAD']]) {
    const { report } = await push(...args)
    expect(report.summary).toBe('force-push to origin/main: drops 1 commit')
    expect(report.lines).toEqual(['abc1234 lost work'])
  }
  expect((await push('--force', 'origin', 'same')).report.summary).toBe('force-push to origin/same: drops no commits')
})

test('a refspec that looks like an option never reaches git', async () => {
  const { calls, report } = await push('--force', 'origin', '+--author=^$:main', '+HEAD:main')
  expect(calls.flat().some(a => a.startsWith('--author'))).toBe(false)
  expect(report.summary).toBe('force-push to origin/main, origin/main: drops at least 1 commit')
  const alone = await push('--force', 'origin', '+--output=x:main')
  expect(alone.calls.flat().some(a => a.startsWith('--output'))).toBe(false)
  expect(alone.report.summary).toBe('force-push to origin/main')
})

test('every refspec is measured', async () => {
  const { report } = await push('--force', 'origin', 'same', 'main')
  expect(report.summary).toBe('force-push to origin/same, origin/main: drops 1 commit')
})

test('deletions and wide pushes are never called harmless', async () => {
  for (const args of [['--force', 'origin', ':main'], ['--force', '--mirror'], ['--force', '--all', 'origin'], ['-fd', 'origin', 'main'], ['--force', 'origin', ':'], ['--force', 'origin', 'nope:main']]) {
    const { report } = await push(...args)
    expect(report.summary).not.toMatch(/drops no commits/)
    expect(report.note.length > 0).toBe(true)
  }
})

test('migrations are held without running anything', async () => {
  for (const command of ['python3 manage.py migrate', 'bin/rails db:migrate', 'alembic upgrade head', 'npx prisma migrate deploy', 'php artisan migrate', 'cd app && npm run migrate']) {
    const risk = classify(command)
    expect(risk?.kind).toBe('migrate')
    const { calls, $ } = fakeGit()
    const report = await measure($, risk, '/repo')
    expect(calls).toEqual([])
    expect(report.summary).toMatch(/^run migrations/)
    expect(report.note).toMatch(/aren't listed/)
  }
})
