import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import pkg from '../package.json' with { type: 'json' }
import { discoverMods, readCatalog, validateSchemas } from './catalog.mjs'
import { checkReport } from './validate.mjs'

export function run(executable, args, cwd) {
  const { status, signal, error, stdout } = spawnSync(executable, args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
    maxBuffer: 8 * 1024 * 1024,
  })
  if (error) throw error
  if (signal) throw new Error(`terminated by ${signal}`)
  if (status !== 0) {
    if (args[1] === 'test') process.stdout.write(stdout)
    if (args[1] === 'validate' && stdout) {
      checkReport(stdout, args.at(-1) === '.' ? 'marketplace' : 'plugin')
    }
    throw new Error(`exit ${status}`)
  }
  return stdout
}

export function runChecks(root, execute = run) {
  console.log(`Node ${process.version} — checking JSON and local schemas`)
  const catalog = readCatalog(root)
  validateSchemas(root, catalog.files)
  const mods = discoverMods(root, catalog)
  const binary = join(root, 'node_modules/.bin/claude')
  const cli = (...args) => {
    console.log(`claude ${args.join(' ')}`)
    return execute(binary, args, root)
  }
  const expected = pkg.devDependencies['@anthropic-ai/claude-code']
  const version = cli('--version').trim().split(/\s+/)[0]
  if (version !== expected) throw new Error(`Expected Claude Code ${expected}, got ${version}`)
  console.log(`Claude Code ${version}`)
  for (const dir of ['.', ...mods]) {
    const report = cli('plugin', 'validate', '--json', dir)
    const warnings = checkReport(report, dir === '.' ? 'marketplace' : 'plugin')
    for (const warning of warnings) console.warn(`Warning: ${warning}`)
    if (dir !== '.') process.stdout.write(cli('plugin', 'test', dir))
  }
}

if (process.argv[1] === import.meta.filename) {
  try {
    runChecks(join(import.meta.dirname, '..'))
  } catch (error) {
    console.error(`Check failed: ${error.message}\nSkipping remaining checks.`)
    process.exitCode = 1
  }
}
