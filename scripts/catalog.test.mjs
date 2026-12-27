import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { discoverMods, readCatalog, validateSchemas } from './catalog.mjs'

function checkout(t) {
  const root = mkdtempSync(join(tmpdir(), 'catalog-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root })
  git('init', '-q')
  return { root, git }
}

test('inspect the working tree including new files, not the index or ignored files', t => {
  const { root, git } = checkout(t)
  const file = join(root, 'new file.json')
  writeFileSync(join(root, '.gitignore'), 'ignored.json\n')
  writeFileSync(join(root, 'ignored.json'), '{')
  writeFileSync(file, '{')
  assert.throws(() => readCatalog(root), /new file\.json/)
  writeFileSync(file, '{}')
  git('add', 'new file.json')
  writeFileSync(file, '{')
  assert.throws(() => readCatalog(root), /new file\.json/)
  rmSync(file)
  assert.equal(readCatalog(root).files.size, 0)
})

test('reject symlinks before reading JSON, including a replaced parent', t => {
  const { root, git } = checkout(t)
  const outside = checkout(t).root
  writeFileSync(join(outside, 'x.json'), '{}')
  symlinkSync(join(outside, 'x.json'), join(root, 'link.json'))
  assert.throws(() => readCatalog(root), /link.json/)
  rmSync(join(root, 'link.json'))
  mkdirSync(join(root, 'dir'))
  writeFileSync(join(root, 'dir/x.json'), '{}')
  git('add', 'dir/x.json')
  rmSync(join(root, 'dir'), { recursive: true })
  symlinkSync(outside, join(root, 'dir'))
  assert.throws(() => readCatalog(root), /dir/)
})

const root = join(import.meta.dirname, '..')
const locales = 'quick-buttons/locales.json'
const schema = 'quick-buttons/locales.schema.json'

function schemaFixture() {
  const files = new Map()
  for (const name of ['buttons', 'locales']) {
    const path = `quick-buttons/${name}.schema.json`
    files.set(path, JSON.parse(readFileSync(join(root, path), 'utf8')))
  }
  files.set(locales, { $schema: './locales.schema.json', en: {} })
  files.set('quick-buttons/buttons.json', { $schema: './buttons.schema.json', buttons: [{ id: 'a' }] })
  return files
}

test('validate dynamic sound keys and report the location of invalid button ids', () => {
  const files = schemaFixture()
  const en = files.get(locales).en
  Object.assign(en, { soundBell: 'Bell', 'soundDing-dong': 'Ring' })
  validateSchemas(root, files)
  en.typo = 'bad'
  assert.throws(() => validateSchemas(root, files), /locales.json.*\/en/)
  delete en.typo
  en.soundBell = 42
  assert.throws(() => validateSchemas(root, files), /\/en\/soundBell/)
  delete en.soundBell
  files.get('quick-buttons/buttons.json').buttons[0].id = '1bad'
  assert.throws(() => validateSchemas(root, files), /buttons.json.*\/buttons\/0\/id/)
})

test('require both the shipped data and the exact local schema link', () => {
  const files = schemaFixture()
  for (const key of [locales, schema]) {
    const copy = new Map(files)
    copy.delete(key)
    assert.throws(() => validateSchemas(root, copy), /locales/)
  }
  for (const ref of [undefined, '../other.schema.json', 'https://example.invalid/x']) {
    files.get(locales).$schema = ref
    assert.throws(() => validateSchemas(root, files), /locales/)
  }
})

test('compile even unused schemas and never load external references', () => {
  const files = schemaFixture()
  for (const invalid of [{ type: 'typo' }, { $schema: 'unknown' }, { $ref: 'https://example.invalid/x' }]) {
    files.set('bad.schema.json', invalid)
    assert.throws(() => validateSchemas(root, files), /bad.schema.json/)
  }
  files.delete('bad.schema.json')
  files.set('other.json', { $schema: '../outside.schema.json' })
  assert.throws(() => validateSchemas(root, files), /other.json/)
})

test('discover each local mod once and require a manifest and tests for each', () => {
  const marketplace = '.claude-plugin/marketplace.json'
  const plugins = [{ source: './quick-buttons' }]
  const catalog = {
    files: new Map([[marketplace, { plugins }], ['quick-buttons/.claude-plugin/plugin.json', {}]]),
    paths: ['quick-buttons/hooks/register.test.tsx'],
  }
  plugins.push({ source: './second mod' }, { source: './second mod/' })
  assert.throws(() => discoverMods(root, catalog), /second mod.*plugin.json/)
  catalog.files.set('second mod/.claude-plugin/plugin.json', {})
  catalog.paths.push('second mod-copy/index.test.ts')
  assert.throws(() => discoverMods(root, catalog), /second mod.*test/)
  catalog.paths.push('second mod/index.test.ts')
  assert.deepEqual(discoverMods(root, catalog), ['./quick-buttons', './second mod'])
  for (const source of [undefined, '../outside', '/tmp', 'https://example.invalid', {}]) {
    plugins[1] = { source }
    assert.throws(() => discoverMods(root, catalog), /marketplace/)
  }
  plugins.length = 0
  assert.throws(() => discoverMods(root, catalog), /marketplace/)
})
