import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { assertInstalled, checkMachinePolicy, checkUpdate, isolatedEnv, pluginCommand, readCandidate, readRevision } from './check-upgrade.mjs'

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'upgrade-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function put(file, content) {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, content)
}

test('candidate includes new files but not local clutter and rejects missing or linked files', t => {
  const root = temporary(t), mod = join(root, 'quick-buttons')
  for (const dir of ['.claude-plugin', 'quick-buttons']) {
    cpSync(join(import.meta.dirname, '..', dir), join(root, dir), { recursive: true,
      filter: file => !file.endsWith('.DS_Store') && !file.endsWith('.claude-plugin/types') })
  }
  put(join(mod, 'CHANGELOG.md'), 'not committed')
  put(join(mod, '.DS_Store'), 'ignore')
  const files = readCandidate(root)
  assert.equal(files.get('quick-buttons/CHANGELOG.md')?.toString(), 'not committed')
  assert.equal(files.has('quick-buttons/.DS_Store'), false)
  renameSync(join(mod, 'assets'), join(root, 'outside'))
  assert.throws(() => readCandidate(root), /assets/)
  symlinkSync(join(root, 'outside'), join(mod, 'assets'))
  assert.throws(() => readCandidate(root), /link/)
})

function installed(t) {
  const profile = temporary(t), id = 'quick-buttons@claude-mods'
  const cache = join(profile, 'plugins/cache/claude-mods/quick-buttons')
  const installPath = join(cache, '2.0.0')
  const entry = { installPath, version: '2.0.0', scope: 'user' }
  const files = new Map([['quick-buttons/hooks/register.tsx', Buffer.from('new')]])
  put(join(cache, '1.9.3/hooks/register.tsx'), 'old')
  put(join(installPath, 'hooks/register.tsx'), 'new')
  function check(entries = [entry], key = id, enabled = true) {
    put(join(profile, 'plugins/installed_plugins.json'), JSON.stringify({ plugins: { [key]: entries } }))
    return assertInstalled(profile, '2.0.0', files, JSON.stringify([{ ...entry, id, enabled }]))
  }
  return { entry, check, profile }
}

test('use the active installation, not an adjacent cache directory', t => {
  const { entry, check, profile } = installed(t)
  assert.equal(check(), entry.installPath)
  assert.throws(() => check([entry], 'wrong'), /installation/)
  assert.throws(() => check([{ ...entry, scope: 'project' }]), /installation/)
  assert.throws(() => check([entry, entry]), /installation/)
  assert.throws(() => check([{ ...entry, version: '1.9.3' }]), /version/)
  assert.throws(() => check([{ ...entry, installPath: profile }]), /cache/)
  put(join(entry.installPath, 'assets/stop.mp3'), 'obsolete')
  assert.throws(() => check(), /stop.mp3/)
  rmSync(join(entry.installPath, 'assets/stop.mp3'))
  put(join(entry.installPath, 'hooks/register.tsx'), 'old')
  assert.throws(() => check(), /register.tsx/)
})

test('missing history names the required commit without fetching', t => {
  const root = temporary(t)
  execFileSync('git', ['init', '-q', root])
  const sha = '9f0ffd33749bd4f47ba4f52acbef69ad23f83fb7'
  assert.throws(() => readRevision(root, sha, isolatedEnv(root)), new RegExp(sha))
})

test('children get only temporary settings and local Git transport', t => {
  const dir = temporary(t)
  t.mock.property(process, 'env', { ...process.env, UPGRADE_TEST_SECRET: 'not-for-children' })
  const env = isolatedEnv(dir)
  assert.equal(env.UPGRADE_TEST_SECRET, undefined)
  assert.equal(env.HOME, dir)
  assert.equal(env.CLAUDE_CONFIG_DIR, join(dir, '.claude'))
  assert.equal(env.GIT_ALLOW_PROTOCOL, 'file')
  assert.equal(env.GIT_NO_LAZY_FETCH, '1')
})

const current = JSON.stringify({ outcome: 'ok', pluginId: 'quick-buttons@claude-mods',
  oldVersion: '1.9.3', newVersion: '1.9.3', updateOutcome: 'up_to_date' })

test('up_to_date is not an upgrade', () => {
  checkUpdate(current, '1.9.3', '1.9.3')
  assert.throws(() => checkUpdate(current, '1.9.3', '2.0.0'), /1.9.3 → 2.0.0/)
  assert.throws(() => checkUpdate('invalid', '1.9.3', '2.0.0'), /JSON/)
})

test('failed CLI and installed TypeScript diagnostics fail the check', t => {
  const dir = temporary(t)
  const run = pluginCommand(process.execPath, isolatedEnv(dir))
  assert.throws(() => run('validate', '--json', 'fixture'), /validate.*exit/)
  const manifest = { type: 'plugin', warnings: [], errors: [] }
  const hook = { file: 'register.tsx', errors: [], warnings: [{ message: 'error TS2322: mismatch' }] }
  const report = JSON.stringify({ success: true, manifest, contents: [hook] })
  put(join(dir, 'app/plugin'), `console.log(${JSON.stringify(report)})`)
  assert.throws(() => run('validate', '--json', 'fixture'), /TS2322/)
})

test('a disabled installation cannot pass with matching files', t => {
  const { check } = installed(t)
  assert.throws(() => check(undefined, undefined, false), /enabled/)
})

test('a symlinked CLI cannot silently skip the check', t => {
  const dir = temporary(t)
  const link = join(dir, 'upgrade.mjs')
  symlinkSync(join(import.meta.dirname, 'check-upgrade.mjs'), link)
  const result = spawnSync(process.execPath, [link, '--unexpected'], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Usage:/)
})

test('managed settings prevent a clean-profile check without modifying policy', t => {
  const root = temporary(t)
  checkMachinePolicy(root)
  const file = join(root, 'etc/claude-code/managed-settings.json')
  const policy = '{"strictKnownMarketplaces":[]}'
  put(file, policy)
  assert.throws(() => checkMachinePolicy(root), /managed settings/)
  assert.equal(readFileSync(file, 'utf8'), policy)
})
