import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import Ajv from 'ajv'

// A tracked directory can have been replaced by a symlink in the working tree.
function localFile(root, path) {
  let current = root
  for (const part of path.split('/')) {
    current = join(current, part)
    const stat = lstatSync(current, { throwIfNoEntry: false })
    if (!stat) return false
    if (stat.isSymbolicLink()) throw new Error(`${path}: symlinks are not supported`)
    if (stat.isFile()) return current === join(root, path)
  }
  return false
}

export function readCatalog(root) {
  const listing = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root, encoding: 'utf8',
  })
  const files = new Map()
  const paths = []
  for (const path of new Set(listing.split('\0'))) {
    if (!path || !localFile(root, path)) continue
    paths.push(path)
    if (!path.endsWith('.json')) continue
    const text = readFileSync(join(root, path), 'utf8')
    try {
      files.set(path, JSON.parse(text))
    } catch (error) {
      const position = error.message.match(/position \d+/)?.[0]
      throw new Error(`${path}: invalid JSON${position ? ` at ${position}` : ''}`)
    }
  }
  return { files, paths }
}

function localPath(root, from, ref) {
  if (typeof ref !== 'string' || !ref || isAbsolute(ref) || /^[a-z][\w+.-]*:/i.test(ref)) {
    throw new Error(`${from}: expected a relative local path`)
  }
  const path = relative(root, resolve(root, dirname(from), ref))
  if (!path || path === '..' || path.startsWith('../') || isAbsolute(path)) {
    throw new Error(`${from}: path outside the repository`)
  }
  return path
}

export function validateSchemas(root, files) {
  const ajv = new Ajv({ strict: true })
  const validators = new Map()
  for (const [path, schema] of files) {
    if (!path.endsWith('.schema.json')) continue
    try {
      validators.set(path, ajv.compile(schema))
    } catch (error) {
      throw new Error(`${path}: invalid schema: ${error.message}`)
    }
  }
  for (const name of ['buttons', 'locales']) {
    const path = `quick-buttons/${name}.json`
    if (files.get(path)?.$schema !== `./${name}.schema.json`) {
      throw new Error(`${path}: expected data with $schema ./${name}.schema.json`)
    }
  }
  for (const [path, data] of files) {
    if (validators.has(path) || data?.$schema === undefined) continue
    const schema = localPath(root, path, data.$schema)
    const validate = validators.get(schema)
    if (!validate) throw new Error(`${path}: missing schema ${schema}`)
    if (!validate(data)) {
      const { instancePath, message } = validate.errors[0]
      throw new Error(`${path} ${instancePath || '/'}: ${message}`)
    }
  }
}

export function discoverMods(root, { files, paths }) {
  const marketplace = '.claude-plugin/marketplace.json'
  const plugins = files.get(marketplace)?.plugins
  if (!Array.isArray(plugins) || !plugins.length) throw new Error(`${marketplace}: expected plugins`)
  const mods = new Set()
  for (const plugin of plugins) {
    // Marketplace sources are relative to the repository, not the manifest directory.
    const source = plugin?.source
    if (typeof source === 'string' && source.split('/').includes('..')) {
      throw new Error(`${marketplace}: parent segment in source ${source}`)
    }
    const dir = localPath(root, 'marketplace.json', source)
    const manifest = `${dir}/.claude-plugin/plugin.json`
    if (!files.has(manifest)) throw new Error(`${marketplace}: missing ${manifest}`)
    if (!paths.some(path => path.startsWith(`${dir}/`) && /\.test\.tsx?$/.test(path))) {
      throw new Error(`${dir}: no plugin tests found`)
    }
    mods.add(`./${dir}`)
  }
  return [...mods]
}
