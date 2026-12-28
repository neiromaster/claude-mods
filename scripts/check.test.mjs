import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { run, runChecks } from './check.mjs'

function marketplace(t, second = './second mod') {
  const root = mkdtempSync(join(tmpdir(), 'mod checks '))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  execFileSync('git', ['init', '-q'], { cwd: root })
  const plugins = [{ source: './quick-buttons' }, { source: second }]
  mkdirSync(join(root, '.claude-plugin'))
  writeFileSync(join(root, '.claude-plugin/marketplace.json'), JSON.stringify({ plugins }))
  for (const dir of ['quick-buttons', 'second mod']) {
    mkdirSync(join(root, dir, '.claude-plugin'), { recursive: true })
    writeFileSync(join(root, dir, '.claude-plugin/plugin.json'), '{}')
    writeFileSync(join(root, dir, 'example.test.ts'), '')
  }
  for (const file of ['buttons.json', 'buttons.schema.json', 'locales.json', 'locales.schema.json']) {
    cpSync(join(import.meta.dirname, '../quick-buttons', file), join(root, 'quick-buttons', file))
  }
  return root
}

function cli(args) {
  if (args[0] === '--version') return '2.1.358 (Claude Code)'
  if (args[1] === 'test') return ''
  const type = args.at(-1) === '.' ? 'marketplace' : 'plugin'
  return JSON.stringify({ success: true, manifest: { type, warnings: [], errors: [] }, contents: [] })
}

test('use the local CLI for each marketplace source, including paths with spaces', t => {
  const root = marketplace(t)
  const calls = []
  runChecks(root, (exe, args, cwd) => {
    assert.equal(cwd, root)
    assert.equal(exe, join(root, 'node_modules/.bin/claude'))
    calls.push(args)
    return cli(args)
  })
  assert.deepEqual(calls, [
    ['--version'], ['plugin', 'validate', '--json', '.'],
    ['plugin', 'validate', '--json', './quick-buttons'], ['plugin', 'test', './quick-buttons'],
    ['plugin', 'validate', '--json', './second mod'], ['plugin', 'test', './second mod'],
  ])
})

for (const dir of ['./quick-buttons', './second mod']) {
  test(`reject TS diagnostics for ${dir} before running that mod`, t => {
    const root = marketplace(t)
    const calls = []
    const execute = (_, args) => {
      calls.push(args)
      if (args[1] !== 'validate' || args.at(-1) !== dir) return cli(args)
      const report = JSON.parse(cli(args))
      const warning = { path: 'line 1, column 2', message: 'error TS2322: mismatch', code: null }
      report.contents.push({ file: 'register.tsx', errors: [], warnings: [warning] })
      return JSON.stringify(report)
    }
    assert.throws(() => runChecks(root, execute), /register.tsx.*line 1, column 2.*TS2322/)
    assert.deepEqual(calls, [
      ['--version'], ['plugin', 'validate', '--json', '.'],
      ['plugin', 'validate', '--json', './quick-buttons'],
      ...(dir === './second mod' ? [
        ['plugin', 'test', './quick-buttons'], ['plugin', 'validate', '--json', './second mod'],
      ] : []),
    ])
  })
}

test('author metadata warning allows both mods to run', t => {
  const tested = []
  runChecks(marketplace(t), (_, args) => {
    if (args[1] === 'test') tested.push(args.at(-1))
    if (args[1] !== 'validate' || args.at(-1) !== './quick-buttons') return cli(args)
    const report = JSON.parse(cli(args))
    report.manifest.warnings.push({ path: 'author', message: 'Missing author', code: null })
    return JSON.stringify(report)
  })
  assert.deepEqual(tested, ['./quick-buttons', './second mod'])
})

test('reject outside paths and linked sources before invoking the CLI', t => {
  const outside = marketplace(t, '../outside')
  const linked = marketplace(t, './linked')
  symlinkSync(outside, join(linked, 'linked'))
  const indirect = marketplace(t, './linked/../second mod')
  writeFileSync(join(indirect, '.gitignore'), 'linked\n')
  symlinkSync(outside, join(indirect, 'linked'))
  for (const root of [outside, linked, indirect]) {
    assert.throws(() => runChecks(root, () => assert.fail('CLI called')), /outside|linked|parent segment/)
  }
})

test('do not mask a version mismatch, malformed report or failing mod', t => {
  const root = marketplace(t)
  assert.throws(() => runChecks(root, () => '2.0.0'), /2\.1\.358/)
  assert.throws(() => runChecks(root, (_, args) => args[1] === 'validate' ? '' : cli(args)), /JSON/)
  assert.throws(() => runChecks(root, (_, args) => {
    if (args[1] === 'test') throw new Error('test failed')
    return cli(args)
  }), /test failed/)
})

test('process failures preserve missing executable, exit status and signal', () => {
  const cwd = import.meta.dirname
  assert.throws(() => run(join(cwd, 'missing-tool'), [], cwd), /ENOENT/)
  assert.throws(() => run(process.execPath, ['-e', 'process.exit(7)'], cwd), /exit 7/)
  assert.throws(() => run(process.execPath, ['-e', 'process.kill(process.pid)'], cwd), /SIGTERM/)
})
