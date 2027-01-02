import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { checkReport } from './validate.mjs'

const id = 'quick-buttons@claude-mods'
const marketplace = '.claude-plugin/marketplace.json'
const contents = [
  '.claude-plugin/plugin.json', 'README.md', 'CHANGELOG.md', 'LICENSE', 'tsconfig.json', 'types/index.d.ts',
  'buttons.json', 'buttons.schema.json', 'locales.json', 'locales.schema.json',
  'hooks/hooks.json', 'hooks/register.tsx', 'hooks/catalog.ts', 'hooks/locales.ts',
  'hooks/audio.test.ts', 'hooks/permissions.test.ts', 'hooks/register.test.tsx', 'hooks/render.test.ts', 'hooks/settings.test.ts',
  'assets/CREDITS.md', 'assets/attention.wav', 'assets/celesta.wav', 'assets/doorbell.mp3',
  'assets/piano.wav', 'assets/rising.mp3', 'assets/vibraphone.wav',
]

function readFile(root, path) {
  let file = root
  for (const part of path.split('/')) {
    file = join(file, part)
    if (lstatSync(file).isSymbolicLink()) throw new Error(`Unexpected link: ${path}`)
  }
  if (!lstatSync(file).isFile()) throw new Error(`Expected file: ${path}`)
  return readFileSync(file)
}

export function readCandidate(root) {
  const paths = [marketplace, ...contents.map(file => `quick-buttons/${file}`)]
  return new Map(paths.map(path => [path, readFile(root, path)]))
}

export function isolatedEnv(home) {
  return {
    PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CI: 'true', NO_COLOR: '1',
    GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file',
    GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1',
  }
}

export function readRevision(root, sha, env) {
  const git = (...args) => execFileSync('git', args, { cwd: root, env, stdio: 'pipe' })
  try {
    git('cat-file', '-e', `${sha}^{commit}`)
  } catch {
    throw new Error(`Missing commit ${sha}; use a checkout with full history`)
  }
  const paths = git('ls-tree', '-rz', '--name-only', sha, '--', marketplace, 'quick-buttons').toString().split('\0').filter(Boolean)
  return new Map(paths.map(path => [path, git('show', `${sha}:${path}`)]))
}

export function assertInstalled(profile, version, files, listing) {
  const registry = JSON.parse(readFile(profile, 'plugins/installed_plugins.json'))
  const entries = registry.plugins?.[id]
  if (entries?.length !== 1 || entries[0].scope !== 'user') throw new Error(`Expected one user installation of ${id}`)
  const entry = entries[0]
  if (entry.version !== version) throw new Error(`Expected installed version ${version}, got ${entry.version}`)
  const expected = join(realpathSync(profile), 'plugins/cache/claude-mods/quick-buttons', version)
  if (realpathSync(entry.installPath) !== expected) throw new Error('Unexpected installation cache path')
  const active = JSON.parse(listing).filter(item => item.id === id && item.scope === 'user')
  if (active.length !== 1 || active[0].enabled !== true || active[0].version !== version ||
      active[0].installPath !== entry.installPath) throw new Error(`Expected ${id} enabled at the registered path`)
  for (const [path, bytes] of files) {
    if (path === marketplace) continue
    if (!readFile(expected, path.slice('quick-buttons/'.length)).equals(bytes)) throw new Error(`Installed bytes differ: ${path}`)
  }
  for (const name of ['chime.wav', 'notification.mp3', 'stop.mp3']) {
    const path = `assets/${name}`
    if (!files.has(`quick-buttons/${path}`) && existsSync(join(expected, path))) throw new Error(`Obsolete asset: ${path}`)
  }
  return entry.installPath
}

const original = '9f0ffd33749bd4f47ba4f52acbef69ad23f83fb7'
const unchanged = 'b1d4583e1f34a66cb95aff20240c4b5de252dd4e'
const release200 = '7cbf7cdae876057e24070be702a0081ff8a2556c'
const release201 = '60e2d5fde50745d928dcb5c23f8a74590b965c70'
const fixtureUrl = 'https://example.invalid/fixture.git'

function put(file, bytes) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, bytes)
}

// Each snapshot gets a fresh work tree and index. No staging, commits or
// remote operations touch the checkout being tested.
function createMarket(dir, env) {
  const remote = join(dir, 'market.git')
  const git = (...args) => execFileSync('git', args, { cwd: dir, env, stdio: 'pipe' })
  git('init', '--bare', '--initial-branch=main', remote)
  return {
    profile(name) {
      const home = join(dir, name)
      mkdirSync(home)
      const config = join(home, '.gitconfig')
      git('config', '--file', config, `url.${pathToFileURL(remote).href}.insteadOf`, fixtureUrl)
      return isolatedEnv(home)
    },
    advance(files) {
      const tree = mkdtempSync(join(dir, 'snapshot-'))
      for (const [path, bytes] of files) put(join(tree, path), bytes)
      const args = ['--git-dir', remote, '--work-tree', tree, '-c', 'core.hooksPath=/dev/null']
      git(...args, 'read-tree', '--empty')
      git(...args, 'add', '--', ...files.keys())
      git(...args, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture snapshot')
    },
  }
}

function withFixture(root, check) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'quick-buttons-upgrade-')))
  try {
    if (!relative(root, dir).startsWith('../')) throw new Error('Temporary directory must be outside the checkout')
    const env = isolatedEnv(dir)
    const cli = join(root, 'node_modules/.bin/claude')
    const pinned = JSON.parse(readFile(root, 'package.json')).devDependencies['@anthropic-ai/claude-code']
    const version = execFileSync(cli, ['--version'], { cwd: dir, env, encoding: 'utf8' }).trim().split(/\s+/)[0]
    if (version !== pinned) throw new Error(`Expected CLI ${pinned}`)
    check({ cli, env, market: createMarket(dir, env) })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function checkUpdate(stdout, before, after) {
  let result
  try { result = JSON.parse(stdout) } catch { throw new Error('plugin update did not return JSON') }
  const expected = before === after ? 'up_to_date' : 'updated'
  if (result?.outcome !== 'ok' || result.pluginId !== id || result.updateOutcome !== expected ||
      result.oldVersion !== before || result.newVersion !== after) {
    throw new Error(`Expected ${before} → ${after}, got ${result?.updateOutcome} (${result?.oldVersion} → ${result?.newVersion})`)
  }
}

export function pluginCommand(cli, env) {
  const cwd = join(env.HOME, 'app')
  mkdirSync(cwd, { recursive: true })
  return (...args) => {
    const result = spawnSync(cli, ['plugin', ...args], { cwd, env, encoding: 'utf8', timeout: 60000 })
    if (result.status !== 0) {
      const hint = args[0] === 'marketplace' ? '; check machine policy and Git transport' : ''
      throw new Error(`plugin ${args[0]}: exit ${result.status ?? result.error?.code ?? result.signal}${hint}`)
    }
    if (args[0] === 'validate') checkReport(result.stdout, 'plugin')
    return result.stdout
  }
}

function install(cli, env) {
  const plugin = pluginCommand(cli, env)
  plugin('marketplace', 'add', fixtureUrl)
  plugin('install', id, '--scope', 'user')
  return plugin
}

// HOME does not isolate system policy. Refuse known local policy sources;
// never change or attempt to override a machine's managed settings.
export function checkMachinePolicy(root = '/') {
  const preferences = 'Library/Managed Preferences'
  const plist = 'com.anthropic.claudecode.plist'
  const paths = [join(preferences, plist), join(preferences, userInfo().username, plist)]
  for (const dir of ['Library/Application Support/ClaudeCode', 'etc/claude-code']) {
    paths.push(join(dir, 'managed-settings.json'), join(dir, 'managed-settings.d'))
  }
  for (const path of paths) {
    try { lstatSync(join(root, path)) } catch (error) {
      if (error.code === 'ENOENT') continue
      throw new Error('Cannot rule out managed settings; use a clean test machine')
    }
    throw new Error('Detected managed settings; use a clean test machine')
  }
}

export function runUpgrade(root = dirname(import.meta.dirname)) {
  checkMachinePolicy()
  withFixture(root, ({ cli, env, market }) => {
    const old = readRevision(root, original, env)
    const control = readRevision(root, unchanged, env)
    const candidate = readCandidate(root)
    market.advance(old)
    const user = market.profile('user')
    const profile = user.CLAUDE_CONFIG_DIR
    const config = new Map([
      [join(profile, 'quick-buttons.buttons.json'), '{"buttons":[{"id":"global"}]}\n'],
      [join(user.HOME, 'app/.claude/quick-buttons.json'), '{"buttons":[{"id":"project"}]}\n'],
    ])
    for (const [file, text] of config) put(file, text)
    const plugin = install(cli, user)
    assertInstalled(profile, '1.9.3', old, plugin('list', '--json'))
    console.log('Installed original 1.9.3')

    function update(before, after) {
      plugin('marketplace', 'update', 'claude-mods')
      checkUpdate(plugin('update', id, '--scope', 'user', '--json'), before, after)
      for (const [file, text] of config) {
        if (readFileSync(file, 'utf8') !== text) throw new Error('User catalog changed')
      }
    }

    market.advance(control)
    update('1.9.3', '1.9.3')
    const hook = 'quick-buttons/hooks/register.tsx'
    const catalog = join(profile, 'plugins/marketplaces/claude-mods')
    if (!readFile(catalog, hook).equals(control.get(hook))) throw new Error('Marketplace did not advance')
    assertInstalled(profile, '1.9.3', old, plugin('list', '--json'))
    console.log('Same version: marketplace advanced, installed bytes stayed unchanged')

    for (const [before, after, revision] of [
      ['1.9.3', '2.0.0', release200],
      ['2.0.0', '2.0.1', release201],
    ]) {
      const files = readRevision(root, revision, env)
      market.advance(files)
      update(before, after)
      assertInstalled(profile, after, files, plugin('list', '--json'))
      console.log(`Upgraded ${before} → ${after} and verified installed files`)
    }

    market.advance(candidate)
    update('2.0.1', '2.0.2')
    plugin('validate', '--json', assertInstalled(profile, '2.0.2', candidate, plugin('list', '--json')))
    console.log('Upgraded 2.0.1 → 2.0.2 and validated installed files')
    update('2.0.2', '2.0.2')
    assertInstalled(profile, '2.0.2', candidate, plugin('list', '--json'))
    console.log('Repeat update: up to date')

    const fresh = market.profile('fresh')
    const clean = install(cli, fresh)
    clean('validate', '--json', assertInstalled(fresh.CLAUDE_CONFIG_DIR, '2.0.2', candidate, clean('list', '--json')))
    console.log('Fresh installation matches candidate')
  })
}

if (import.meta.main ?? (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === import.meta.filename)) {
  if (process.argv.length !== 2) {
    console.error('Usage: node scripts/check-upgrade.mjs')
    process.exit(1)
  }
  // Re-exec the entire check with networking disabled, including CLI children.
  const [program, ...args] = process.platform === 'darwin'
    ? ['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)(deny network*)']
    : ['unshare', '--user', '--map-root-user', '--net', '--']
  const entry = `import { runUpgrade } from ${JSON.stringify(import.meta.url)}
    try { runUpgrade() } catch (error) {
      console.error('Upgrade check failed:', error.message)
      process.exitCode = 1
    }`
  const child = spawnSync(program, [...args, process.execPath, '--input-type=module', '-e', entry], {
    stdio: 'inherit', env: { PATH: process.env.PATH, TMPDIR: tmpdir() },
  })
  if (child.error) console.error(`Cannot start network isolation: ${child.error.code}`)
  process.exitCode = child.status ?? 1
}
