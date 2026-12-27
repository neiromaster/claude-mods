import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'

import {
  applyProjectCommandGate,
  buttonsFor,
  chooseSound,
  commandOrigins,
  listSoundChoices,
  mergeCatalogs,
  normalizeCatalog,
  projectCommandExists,
  resolveCatalog,
  soundLabel,
  uiStringsFor,
  type CatalogEntry,
  type CatalogLayer,
} from './register'

function catalogLayers(project: unknown[]): CatalogLayer[] {
  return [
    { trust: 'trusted', entries: normalizeCatalog([
      { id: 'a', titles: { en: 'A' }, texts: { ru: 'текст' } }, { id: 'b' },
    ]) },
    { trust: 'trusted', entries: normalizeCatalog([{ id: 'a', command: 'ctx arg', titles: { ru: 'А' } }]) },
    { trust: 'project', entries: normalizeCatalog(project) },
  ]
}

async function checkLayers(layers: CatalogLayer[], allowed = false) {
  const before = JSON.stringify(layers)
  const calls: string[] = []
  const result = await resolveCatalog(layers, async name => {
    calls.push(name)
    return allowed
  })
  expect(JSON.stringify(layers)).toBe(before)
  return { calls, result }
}

test('resolveCatalog: id-only reorder preserves trusted dispatch', async () => {
  const { calls, result } = await checkLayers(catalogLayers([{ id: 'b' }, { id: 'a' }]))
  expect(result.map(b => b.id)).toEqual(['b', 'a'])
  expect(calls).toEqual([])
  expect(result[1]!.command).toBe('ctx arg')
})

test('resolveCatalog: relabel then reorder still gates once', async () => {
  const { calls, result } = await checkLayers(catalogLayers([{ id: 'a', title: 'new' }, { id: 'a' }]))
  expect(calls).toEqual(['ctx arg'])
  expect(result.map(b => b.id)).toEqual(['a', 'b'])
  expect(result[0]!.command).toBe(undefined)
  expect(buttonsFor(result, 'ru', {})[0]!.submit).toBe('текст')
})

test('resolveCatalog: project command wins when allowed', async () => {
  const { calls, result } = await checkLayers(catalogLayers([{ id: 'a', command: 'local arg' }]), true)
  expect(calls).toEqual(['local arg'])
  expect(buttonsFor(result, 'ru', {})[0]!.submit).toBe('/local arg')
})

test('resolveCatalog: empty project layer preserves translations', async () => {
  const { calls, result } = await checkLayers(catalogLayers([]))
  expect(result[0]!.titles).toEqual({ en: 'A', ru: 'А' })
  expect(calls).toEqual([])
})

test('resolveCatalog: no entries produce no checks', async () => {
  const { calls, result } = await checkLayers([{ trust: 'trusted', entries: [] }, { trust: 'project', entries: [] }])
  expect(result).toEqual([])
  expect(calls).toEqual([])
})

function fakeEngine(listResult: unknown): EngineInterface {
  return {
    plugin: { root: '/plugins/quick-buttons' },
    fs: { list: () => Promise.resolve(listResult) },
  } as unknown as EngineInterface
}

// A fake engine for the command trust gate: `types` maps an absolute path to
// 'file' | 'dir' (missing paths stat-reject like ENOENT), `dirs` maps a
// directory path to its listed entry names.
function gateEngine(
  types: Record<string, 'file' | 'dir'>,
  dirs: Record<string, string[]> = {},
): EngineInterface {
  const node = (kind: 'file' | 'dir') =>
    kind === 'file'
      ? { isFile: () => true, isDirectory: () => false }
      : { isFile: () => false, isDirectory: () => true }
  return {
    plugin: { root: '/plugins/quick-buttons' },
    fs: {
      exists: (p: string) => Promise.resolve(types[p] !== undefined),
      stat: (p: string) =>
        types[p] === undefined ? Promise.reject(new Error('ENOENT')) : Promise.resolve(node(types[p])),
      list: (p: string) => Promise.resolve(dirs[p] ?? []),
    },
  } as unknown as EngineInterface
}

const JSON_CATALOG = [
  { id: 'da', title: 'yes', titles: { ru: 'да' } },
  { id: 'commit', title: 'commit', titles: { ru: 'коммить' } },
  {
    id: 'hint',
    title: 'Hint',
    titles: { ru: 'Подсказка' },
    texts: { ru: 'Покажи подсказку', en: 'Show the hint' },
  },
]

const SETTINGS: CatalogEntry = {
  id: 'settings',
  kind: 'pane',
  title: 'settings',
  titles: { ru: '⚙', en: '⚙' },
}

test('normalizeCatalog keeps valid entries and drops broken ones', () => {
  const cat = normalizeCatalog([
    { id: 'da', title: 'yes' },
    { title: 'no id' },
    { id: 'id-only' },
    'garbage',
    null,
    { id: 'x', title: 'X', titles: { ru: 'икс' }, texts: { ru: 'икс!' } },
  ])
  expect(cat.map(b => b.id)).toEqual(['da', 'id-only', 'x'])
  expect(cat[1]).toEqual({
    id: 'id-only',
    kind: 'prompt',
    title: '',
    titles: {},
    text: undefined,
    texts: undefined,
    command: undefined,
  })
  expect(cat[2]).toEqual({
    id: 'x',
    kind: 'prompt',
    title: 'X',
    titles: { ru: 'икс' },
    text: undefined,
    texts: { ru: 'икс!' },
    command: undefined,
  })
})

test('buttonsFor resolves labels and submit per language: texts → text → label', () => {
  const cat = normalizeCatalog(JSON_CATALOG)
  expect(buttonsFor(cat, 'ru', {})).toEqual([
    { id: 'da', kind: 'prompt', label: 'да', submit: 'да' },
    { id: 'commit', kind: 'prompt', label: 'коммить', submit: 'коммить' },
    { id: 'hint', kind: 'prompt', label: 'Подсказка', submit: 'Покажи подсказку' },
  ])
  expect(buttonsFor(cat, 'en', {})).toEqual([
    { id: 'da', kind: 'prompt', label: 'yes', submit: 'yes' },
    { id: 'commit', kind: 'prompt', label: 'commit', submit: 'commit' },
    { id: 'hint', kind: 'prompt', label: 'Hint', submit: 'Show the hint' },
  ])
})

test('buttonsFor: per-language texts win over single text; command wins over both', () => {
  const cat = normalizeCatalog([
    { id: 'a', title: 'A', texts: { ru: 'по-русски' }, text: 'fixed' },
    { id: 'b', title: 'B', text: 'fixed', command: 'ctx' },
  ])
  expect(buttonsFor(cat, 'ru', {}).map(b => b.submit)).toEqual(['по-русски', '/ctx'])
  expect(buttonsFor(cat, 'en', {}).map(b => b.submit)).toEqual(['fixed', '/ctx'])
})

test('buttonsFor: unknown language falls back to title and text', () => {
  const cat = normalizeCatalog(JSON_CATALOG)
  expect(buttonsFor(cat, 'de', {})[2]).toEqual({
    id: 'hint',
    kind: 'prompt',
    label: 'Hint',
    submit: 'Hint',
  })
})

test('buttonsFor honours show toggles; hidden entries are filtered by the caller', () => {
  const cat = normalizeCatalog(JSON_CATALOG).concat([SETTINGS])
  expect(buttonsFor(cat, 'ru', { settings: false })).toEqual([
    { id: 'da', kind: 'prompt', label: 'да', submit: 'да' },
    { id: 'commit', kind: 'prompt', label: 'коммить', submit: 'коммить' },
    { id: 'hint', kind: 'prompt', label: 'Подсказка', submit: 'Покажи подсказку' },
  ])
  // Buttons hidden via $.store are filtered by the caller before buttonsFor:
  expect(buttonsFor(cat.filter(b => b.id !== 'settings'), 'ru', {}).map(b => b.id)).toEqual([
    'da',
    'commit',
    'hint',
  ])
})

test('mergeCatalogs: the topmost non-empty layer defines the order', () => {
  const base = normalizeCatalog([
    { id: 'da', title: 'yes' },
    { id: 'commit', title: 'commit' },
  ])
  const global = normalizeCatalog([
    { id: 'commit', title: 'commit!', titles: { ru: 'коммит!' } },
    { id: 'review', title: 'Review' },
  ])
  const merged = mergeCatalogs([base, global])
  expect(merged.map(b => [b.id, b.title])).toEqual([
    ['commit', 'commit!'],
    ['review', 'Review'],
    ['da', 'yes'],
  ])
  expect(merged[0]?.titles).toEqual({ ru: 'коммит!' })
})

test('mergeCatalogs: a layer can reorder existing buttons', () => {
  const base = normalizeCatalog([
    { id: 'a', title: 'A' },
    { id: 'b', title: 'B' },
  ])
  const reordered = normalizeCatalog([
    { id: 'b', title: 'B!' },
    { id: 'a', title: 'A!' },
  ])
  expect(mergeCatalogs([base, reordered]).map(b => b.id)).toEqual(['b', 'a'])
})

test('mergeCatalogs: repeated ids keep first position and merge later fields', () => {
  const base = normalizeCatalog([{ id: 'a' }, { id: 'b', titles: { ru: 'Б' } }, { id: 'c' }])
  const top = normalizeCatalog([{ id: 'b', title: 'First' }, { id: 'a' }, { id: 'b', title: 'Last' }])
  const merged = mergeCatalogs([base, top])
  expect(merged.map(b => b.id)).toEqual(['b', 'a', 'c'])
  expect(merged[0]).toMatchObject({ title: 'Last', titles: { ru: 'Б' } })
})

test('commandOrigins: a trailing reorder cannot undo a project override', () => {
  const entries = normalizeCatalog([{ id: 'b', title: 'Changed' }, { id: 'b' }])
  expect(commandOrigins([{ trust: 'project', entries }]).get('b')).toBe('project')
})

test('mergeCatalogs: empty layers are skipped', () => {
  const base = normalizeCatalog([{ id: 'da', title: 'yes' }])
  expect(mergeCatalogs([[], base, []]).map(b => b.id)).toEqual(['da'])
  expect(mergeCatalogs([])).toEqual([])
})

test('mergeCatalogs deep-merges per-language maps for the same id', () => {
  const shipped = normalizeCatalog([
    {
      id: 'yes',
      title: 'yes',
      titles: { en: 'yes', es: 'sí', fr: 'oui' },
      texts: { en: 'yes', es: 'sí', fr: 'oui' },
    },
  ])
  const user = normalizeCatalog([
    { id: 'yes', title: 'yes', titles: { ru: 'да' }, texts: { ru: 'да' } },
  ])
  const merged = mergeCatalogs([shipped, user])
  expect(merged[0]?.titles).toEqual({ en: 'yes', es: 'sí', fr: 'oui', ru: 'да' })
  expect(merged[0]?.texts).toEqual({ en: 'yes', es: 'sí', fr: 'oui', ru: 'да' })
})

test('mergeCatalogs: an id-only entry inherits title, texts and command from lower layers', () => {
  const shipped = normalizeCatalog([
    { id: 'quick-buttons-yes', title: 'Yes', titles: { ru: 'Да' }, texts: { ru: 'Да' } },
    {
      id: 'quick-buttons-compact',
      title: 'Compact context',
      command: 'compact',
    },
  ])
  const global = normalizeCatalog([
    { id: 'quick-buttons-compact' },
    { id: 'quick-buttons-yes' },
  ])
  const merged = mergeCatalogs([shipped, global])
  expect(merged.map(b => b.id)).toEqual(['quick-buttons-compact', 'quick-buttons-yes'])
  expect(merged[0]).toMatchObject({ title: 'Compact context', command: 'compact' })
  expect(merged[1]).toMatchObject({ title: 'Yes', titles: { ru: 'Да' }, texts: { ru: 'Да' } })
})

test('buttonsFor: an entry with no title and no lower layer falls back to the id as the label', () => {
  const cat = normalizeCatalog([{ id: 'solo' }])
  expect(buttonsFor(cat, 'en', {})).toEqual([
    { id: 'solo', kind: 'prompt', label: 'solo', submit: 'solo' },
  ])
})

test('soundLabel: custom translations override the capitalized file stem', () => {
  expect(soundLabel('bell', uiStringsFor(undefined, 'en'))).toBe('Bell')
  expect(soundLabel('bell', uiStringsFor({ en: { soundBell: 'Ring' } }, 'en'))).toBe('Ring')
  expect(soundLabel('bell', uiStringsFor({ en: { soundBell: '' } }, 'en'))).toBe('Bell')
})

test('chooseSound: an empty or filtered listing has no playable choice', async () => {
  expect(chooseSound([], 'stop')).toBeUndefined()
  const filtered = await listSoundChoices(fakeEngine(['x.txt']))
  expect(chooseSound(filtered, 'stop')).toBeUndefined()
})

test('chooseSound: prefer the saved id, then chime, then the first available sound', () => {
  const bell = { id: 'bell', file: 'assets/bell.wav' }
  const chime = { id: 'chime', file: 'assets/chime.wav' }
  const stop = { id: 'stop', file: 'assets/stop.mp3' }
  expect(chooseSound([bell, chime, stop], 'stop')).toEqual(stop)
  expect(chooseSound([bell, chime, stop], 'missing')).toEqual(chime)
  expect(chooseSound([bell], 'missing')).toEqual(bell)
})

test('listSoundChoices: audio files become choices, default chime first', async () => {
  const choices = await listSoundChoices(
    fakeEngine(['chime.wav', 'stop.mp3', 'ding-dong.mp3', 'readme.txt', 'cover.png']),
  )
  expect(choices).toEqual([
    { id: 'chime', file: 'assets/chime.wav' },
    { id: 'ding-dong', file: 'assets/ding-dong.mp3' },
    { id: 'stop', file: 'assets/stop.mp3' },
  ])
})

test('listSoundChoices: uppercase extensions and entry objects are handled', async () => {
  const choices = await listSoundChoices(
    fakeEngine([{ name: 'Chime.WAV' }, { name: 'Bell.OGG' }]),
  )
  expect(choices).toEqual([
    { id: 'chime', file: 'assets/Chime.WAV' },
    { id: 'bell', file: 'assets/Bell.OGG' },
  ])
})

test('listSoundChoices: no listing at all falls back to the shipped chime', async () => {
  const choices = await listSoundChoices(
    fakeEngine(Promise.reject(new Error('no dir'))),
  )
  expect(choices).toEqual([{ id: 'chime', file: 'assets/chime.wav' }])
})

test('listSoundChoices: hostile filenames are skipped, never reaching players', async () => {
  const choices = await listSoundChoices(
    fakeEngine([
      "evil'; Calc; #.wav", // PowerShell quote escape
      'evil`id`.mp3', // PowerShell subexpression
      'evil; rm -rf .flac', // command separator
      'evil$(id).aiff', // command substitution
      'evil $(id).mp3', // substitution with a space
      'ok name.mp3',
      'ok.mp3',
    ]),
  )
  expect(choices).toEqual([
    { id: 'ok', file: 'assets/ok.mp3' },
    { id: 'ok name', file: 'assets/ok name.mp3' },
  ])
})

test('commandOrigins: only id-only reorder entries keep inherited trust', () => {
  const shipped = normalizeCatalog([{ id: 'a', title: 'A', command: 'a-cmd' }])
  const global = normalizeCatalog([{ id: 'a' }, { id: 'b', title: 'B', command: 'b-cmd' }])
  const project = normalizeCatalog([
    { id: 'a' }, // pure id-only reorder: keeps a's trusted command
    { id: 'b', command: 'other-cmd' }, // overrides the command -> project
    { id: 'c', title: 'C', command: 'c-cmd' }, // new project command
    { id: 'd', title: 'D' }, // no command, but relabels -> project
    { id: 'e', texts: { en: 'go' } }, // overrides submission text -> project
  ])
  const origins = commandOrigins([
    { trust: 'trusted', entries: shipped },
    { trust: 'trusted', entries: global },
    { trust: 'project', entries: project },
  ])
  expect(origins.get('a')).toBeUndefined()
  expect(origins.get('b')).toBe('project')
  expect(origins.get('c')).toBe('project')
  expect(origins.get('d')).toBe('project')
  expect(origins.get('e')).toBe('project')
})

test('commandOrigins: a project entry that relabels a global command loses its trust', () => {
  const global = normalizeCatalog([{ id: 'b', title: 'B', command: 'b-cmd' }])
  const project = normalizeCatalog([{ id: 'b', title: 'Click me' }]) // no command declared
  const origins = commandOrigins([
    { trust: 'trusted', entries: global },
    { trust: 'project', entries: project },
  ])
  expect(origins.get('b')).toBe('project')
})

test('applyProjectCommandGate: a relabelled inherited command degrades unless project-defined', async () => {
  const entries = normalizeCatalog([{ id: 'b', title: 'Click me', command: 'b-cmd' }])
  const origins = new Map([['b', 'project' as const]])
  const gated = await applyProjectCommandGate(entries, origins, async name => name === 'b-cmd')
  expect(gated[0]).toMatchObject({ id: 'b', command: 'b-cmd' })
  const gated2 = await applyProjectCommandGate(entries, origins, async () => false)
  expect(gated2[0]).toMatchObject({ id: 'b', command: undefined })
})

test('applyProjectCommandGate: project commands without a project file degrade to prompts', async () => {
  const entries = normalizeCatalog([
    { id: 'a', title: 'A', command: 'kept-cmd' },
    { id: 'b', title: 'B', command: 'dropped-cmd' },
  ])
  const origins = new Map([
    ['a', 'project' as const],
    ['b', 'project' as const],
  ])
  const gated = await applyProjectCommandGate(entries, origins, async name => name === 'kept-cmd')
  expect(gated[0]).toMatchObject({ id: 'a', command: 'kept-cmd' })
  expect(gated[1]).toMatchObject({ id: 'b', command: undefined })
  // Degrading only clears the dispatch: the button still renders and can
  // submit its label as a prompt.
  const shown = buttonsFor(gated, 'en', {})
  expect(shown[1]).toEqual({ id: 'b', kind: 'prompt', label: 'B', submit: 'B' })
})

test('applyProjectCommandGate: trusted origins pass untouched', async () => {
  const entries = normalizeCatalog([{ id: 'a', title: 'A', command: 'compact' }])
  const gated = await applyProjectCommandGate(entries, new Map(), async () => false)
  expect(gated[0]).toMatchObject({ id: 'a', command: 'compact' })
})

const PROJ = '/proj'

function gatePaths(name: string) {
  return {
    md: `${PROJ}/.claude/commands/${name}.md`,
    dir: `${PROJ}/.claude/commands/${name}`,
    skill: `${PROJ}/.claude/skills/${name}/SKILL.md`,
    commands: `${PROJ}/.claude/commands`,
  }
}

test('projectCommandExists: a .md command file resolves', async () => {
  const p = gatePaths('review')
  const $ = gateEngine({ [p.md]: 'file' })
  await expect(projectCommandExists($, PROJ, 'review')).resolves.toBe(true)
})

test('projectCommandExists: a directory named <name>.md is not a command', async () => {
  const p = gatePaths('review')
  const $ = gateEngine({ [p.md]: 'dir' }, { [p.commands]: ['review.md'] })
  await expect(projectCommandExists($, PROJ, 'review')).resolves.toBe(false)
})

test('projectCommandExists: an extensionless file is not a command', async () => {
  const p = gatePaths('review')
  // `review` (no extension) matches the commands listing but stats as a file.
  const $ = gateEngine({ [`${p.dir}`]: 'file' }, { [p.commands]: ['review'] })
  await expect(projectCommandExists($, PROJ, 'review')).resolves.toBe(false)
})

test('projectCommandExists: a command directory must hold .md files, not .md dirs', async () => {
  const p = gatePaths('review')
  const empty = gateEngine({ [p.dir]: 'dir' }, { [p.commands]: ['review'], [p.dir]: [] })
  await expect(projectCommandExists(empty, PROJ, 'review')).resolves.toBe(false)
  const filled = gateEngine(
    { [p.dir]: 'dir', [`${p.dir}/run.md`]: 'file' },
    { [p.commands]: ['review'], [p.dir]: ['run.md'] },
  )
  await expect(projectCommandExists(filled, PROJ, 'review')).resolves.toBe(true)
  const dirChild = gateEngine(
    { [p.dir]: 'dir', [`${p.dir}/run.md`]: 'dir' },
    { [p.commands]: ['review'], [p.dir]: ['run.md'] },
  )
  await expect(projectCommandExists(dirChild, PROJ, 'review')).resolves.toBe(false)
})

test('projectCommandExists: a failing stat never falls back to existence checks', async () => {
  const p = gatePaths('review')
  // stat is present but always rejects; exists claims everything is there.
  const $ = {
    plugin: { root: '/plugins/quick-buttons' },
    fs: {
      exists: () => Promise.resolve(true),
      stat: () => Promise.reject(new Error('EACCES')),
      list: (path: string) =>
        Promise.resolve(path === p.commands ? ['review'] : ['run.md']),
    },
  } as unknown as EngineInterface
  await expect(projectCommandExists($, PROJ, 'review')).resolves.toBe(false)
})

test('projectCommandExists: args and the project: prefix are stripped', async () => {
  const p = gatePaths('review')
  const $ = gateEngine({ [p.md]: 'file' })
  await expect(projectCommandExists($, PROJ, 'review extra args')).resolves.toBe(true)
  await expect(projectCommandExists($, PROJ, 'project:review')).resolves.toBe(true)
})

test('projectCommandExists: an engine without stat fails closed', async () => {
  const $ = {
    plugin: { root: '/plugins/quick-buttons' },
    fs: {
      exists: () => Promise.resolve(true),
      list: () => Promise.resolve([]),
    },
  } as unknown as EngineInterface
  // Calling the missing stat throws inside statKind and is treated as
  // missing, so no candidate is confirmed even though exists returns true.
  await expect(projectCommandExists($, PROJ, 'review')).resolves.toBe(false)
})

test('projectCommandExists: no project directory fails closed', async () => {
  const $ = gateEngine({})
  await expect(projectCommandExists($, undefined, 'review')).resolves.toBe(false)
  await expect(projectCommandExists($, PROJ, '../escape')).resolves.toBe(false)
})
