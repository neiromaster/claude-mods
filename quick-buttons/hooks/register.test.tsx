import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import {
  buttonsFor,
  projectIds,
  mergeCatalogs,
  normalizeCatalog,
  resolveCatalog,
  type CatalogEntry,
  type CatalogLayer,
} from './catalog'
import { uiStringsFor } from './locales'
import { chooseSound, listSoundChoices, soundLabel } from './register'

function catalogLayers(project: unknown[]): CatalogLayer[] {
  return [
    { trust: 'trusted', entries: normalizeCatalog([
      { id: 'a', titles: { en: 'A' }, texts: { ru: 'текст' } }, { id: 'b' },
    ]) },
    { trust: 'trusted', entries: normalizeCatalog([{ id: 'a', command: 'ctx arg', titles: { ru: 'А' } }]) },
    { trust: 'project', entries: normalizeCatalog(project) },
  ]
}

function checkLayers(layers: CatalogLayer[]) {
  const before = JSON.stringify(layers)
  const { entries: result, project } = resolveCatalog(layers)
  expect(JSON.stringify(layers)).toBe(before)
  return { result, project }
}

test('resolveCatalog: id-only reorder preserves trusted dispatch', () => {
  const { project, result } = checkLayers(catalogLayers([{ id: 'b' }, { id: 'a' }]))
  expect(result.map(b => b.id)).toEqual(['b', 'a'])
  expect(project.size).toBe(0)
  expect(result[1]!.command).toBe('ctx arg')
})

test('resolveCatalog: relabel then reorder keeps the command for explicit verification', () => {
  const { project, result } = checkLayers(catalogLayers([{ id: 'a', title: 'new' }, { id: 'a' }]))
  expect([...project]).toEqual(['a'])
  expect(result.map(b => b.id)).toEqual(['a', 'b'])
  expect(result[0]!.command).toBe('ctx arg')
  expect(result[0]!.texts?.ru).toBe('текст')
})

test('resolveCatalog: project command wins over text', () => {
  const { result, project } = checkLayers(catalogLayers([{ id: 'a', command: 'local arg' }]))
  expect([...project]).toEqual(['a'])
  expect(buttonsFor(result, 'ru', {})[0]!.submit).toBe('/local arg')
})

test('resolveCatalog: empty project layer preserves translations', () => {
  const { result, project } = checkLayers(catalogLayers([]))
  expect(result[0]!.titles).toEqual({ en: 'A', ru: 'А' })
  expect(project.size).toBe(0)
})

test('resolveCatalog: no entries produce no checks', () => {
  const { project, result } = checkLayers([{ trust: 'trusted', entries: [] }, { trust: 'project', entries: [] }])
  expect(result).toEqual([])
  expect(project.size).toBe(0)
})

function fakeEngine(listResult: unknown): EngineInterface {
  return {
    plugin: { root: '/plugins/quick-buttons' },
    fs: { list: () => Promise.resolve(listResult) },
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

test('projectIds: a trailing reorder cannot undo a project override', () => {
  const entries = normalizeCatalog([{ id: 'b', title: 'Changed' }, { id: 'b' }])
  expect(projectIds([{ trust: 'project', entries }]).has('b')).toBe(true)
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

test('chooseSound: prefer the saved id, then attention, then the first available sound', () => {
  const bell = { id: 'bell', file: 'assets/bell.wav' }
  const attention = { id: 'attention', file: 'assets/attention.wav' }
  const stop = { id: 'stop', file: 'assets/stop.mp3' }
  expect(chooseSound([bell, attention, stop], 'stop')).toEqual(stop)
  expect(chooseSound([bell, attention, stop], 'missing')).toEqual(attention)
  expect(chooseSound([bell], 'missing')).toEqual(bell)
})

test('retired sound IDs fall back to Attention without replacing a valid choice', async () => {
  const choices = await listSoundChoices(fakeEngine(['rising.mp3', 'doorbell.mp3', 'attention.wav',
    'piano.wav', 'vibraphone.wav', 'celesta.wav']))
  expect(choices.length).toBe(6)
  for (const id of ['chime', 'notification', 'stop']) {
    expect(chooseSound(choices, id)?.file).toBe('assets/attention.wav')
  }
  expect(chooseSound(choices, 'celesta')?.file).toBe('assets/celesta.wav')
  expect(soundLabel('attention', uiStringsFor(undefined, 'ru'))).toBe('Сигнал внимания')
})

test('listSoundChoices: audio files become choices, default attention first', async () => {
  const choices = await listSoundChoices(
    fakeEngine(['attention.wav', 'stop.mp3', 'alert.mp3', 'readme.txt', 'cover.png']),
  )
  expect(choices).toEqual([
    { id: 'attention', file: 'assets/attention.wav' },
    { id: 'alert', file: 'assets/alert.mp3' },
    { id: 'stop', file: 'assets/stop.mp3' },
  ])
})

test('listSoundChoices: uppercase extensions and entry objects are handled', async () => {
  const choices = await listSoundChoices(
    fakeEngine([{ name: 'Attention.WAV' }, { name: 'Bell.OGG' }]),
  )
  expect(choices).toEqual([
    { id: 'attention', file: 'assets/Attention.WAV' },
    { id: 'bell', file: 'assets/Bell.OGG' },
  ])
})

test('listSoundChoices: no listing at all falls back to the shipped attention signal', async () => {
  const choices = await listSoundChoices(
    fakeEngine(Promise.reject(new Error('no dir'))),
  )
  expect(choices).toEqual([{ id: 'attention', file: 'assets/attention.wav' }])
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

test('projectIds: only id-only reorder entries keep inherited trust', () => {
  const shipped = normalizeCatalog([{ id: 'a', title: 'A', command: 'a-cmd' }])
  const global = normalizeCatalog([{ id: 'a' }, { id: 'b', title: 'B', command: 'b-cmd' }])
  const project = normalizeCatalog([
    { id: 'a' }, // pure id-only reorder: keeps a's trusted command
    { id: 'b', command: 'other-cmd' }, // overrides the command -> project
    { id: 'c', title: 'C', command: 'c-cmd' }, // new project command
    { id: 'd', title: 'D' }, // no command, but relabels -> project
    { id: 'e', texts: { en: 'go' } }, // overrides submission text -> project
  ])
  const origins = projectIds([
    { trust: 'trusted', entries: shipped },
    { trust: 'trusted', entries: global },
    { trust: 'project', entries: project },
  ])
  expect(origins.has('a')).toBe(false)
  expect(origins.has('b')).toBe(true)
  expect(origins.has('c')).toBe(true)
  expect(origins.has('d')).toBe(true)
  expect(origins.has('e')).toBe(true)
})

test('projectIds: a project entry that relabels a global command loses its trust', () => {
  const global = normalizeCatalog([{ id: 'b', title: 'B', command: 'b-cmd' }])
  const project = normalizeCatalog([{ id: 'b', title: 'Click me' }]) // no command declared
  const origins = projectIds([
    { trust: 'trusted', entries: global },
    { trust: 'project', entries: project },
  ])
  expect(origins.has('b')).toBe(true)
})
