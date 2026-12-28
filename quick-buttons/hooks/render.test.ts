import { test, expect } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import { resolveInputs } from './catalog'
import { createRenderCache, renderLocales, shippedEntries } from './register'

const shipped = '/mod/buttons.json'
const locales = '/mod/locales.json'
const globalPath = '/home/.claude/quick-buttons.buttons.json'
const project = '/app/.claude/quick-buttons.json'
const catalog = (title: string) => JSON.stringify({ buttons: [{ id: 'a', title }] })
const cacheForApp = () => createRenderCache('/mod', '/app')
function fixture() {
  const files = new Map([[shipped, catalog('base')], [locales, '{"en":{"settings":"Test"}}'],
    [globalPath, catalog('global')], [project, catalog('project')]])
  const reads: string[] = []
  const fs = { async read(path: string, opts?: { as: string }) {
    reads.push(path)
    const text = files.get(path)
    if (text === undefined) throw Error('ENOENT')
    if (text === 'denied') throw Error('EACCES')
    return opts?.as === 'bytes' ? { base64: btoa(text) } : text
  } }
  const env = { get: async (name: string): Promise<string | undefined> => name === 'HOME' ? '/home' : undefined }
  const $ = { plugin: { root: '/mod' }, fs, env } as unknown as EngineInterface
  return { $, files, reads, fs, env }
}
function gate() {
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  return { wait, release }
}
function delayRead(h: ReturnType<typeof fixture>, path: string) {
  const entered = gate(), resume = gate(), read = h.fs.read
  h.fs.read = async (file, opts) => {
    const value = await read(file, opts)
    if (file === path) {
      h.fs.read = read
      entered.release()
      await resume.wait
    }
    return value
  }
  return { entered: entered.wait, release: resume.release }
}

test('bundled inputs retry failures but cache valid empty data', async () => {
  const h = fixture(), cache = cacheForApp()
  for (const bad of ['denied', '{', '[]']) {
    h.files.set(shipped, bad)
    h.files.set(locales, bad)
    expect(await renderLocales(h.$, cache)).toEqual({})
    expect(await shippedEntries(h.$, cache)).toBeUndefined()
  }
  h.files.set(shipped, '{"buttons":[]}')
  h.files.set(locales, '{}')
  for (let i = 0; i < 2; i++) {
    expect(await renderLocales(h.$, cache)).toEqual({})
    expect(await shippedEntries(h.$, cache)).toEqual([])
  }
  expect(h.reads.length).toBe(8)
})

for (const path of [shipped, locales]) test(`concurrent loads share ${path} only within one generation`, async () => {
  const h = fixture(), cache = cacheForApp()
  const load = (c: typeof cache) => path === shipped ? shippedEntries(h.$, c) : renderLocales(h.$, c)
  const hold = delayRead(h, path)
  const first = load(cache)
  await hold.entered
  const second = load(cache)
  h.files.set(path, path === shipped ? catalog('new') : '{"en":{"settings":"new"}}')
  const next = cacheForApp(), newer = await load(next)
  hold.release()
  const old = await first
  expect(await second).toBe(old)
  expect(await load(next)).toBe(newer)
  expect(JSON.stringify(newer).includes('new')).toBe(true)
  expect(JSON.stringify(old).includes('new')).toBe(false)
  expect(h.reads).toEqual([path, path])
})

import { readMutableInputs, readSnapshot } from './register'

test('raw inputs distinguish absence, errors and byte changes', async () => {
  const h = fixture()
  h.files.delete(project)
  const absent = await readMutableInputs(h.$, '/app')
  expect(absent.project.state).toBe('absent')
  expect(resolveInputs([], absent).reusable).toBe(true)
  for (const [text, status] of [['denied', 'unknown'], ['bad', 'invalid'], ['{}', 'invalid'], ['{"buttons":[]}', 'present']] as const) {
    h.files.set(project, text)
    const inputs = await readMutableInputs(h.$, '/app')
    const { snapshot, reusable } = resolveInputs([], inputs)
    expect(inputs.project.state).toBe(text === 'denied' ? 'error' : 'read')
    expect(snapshot.status).toBe(status)
    expect(snapshot.bytes).toBe(text === 'denied' ? '' : btoa(text))
    expect(reusable).toBe(status === 'present')
  }
  h.env.get = async () => undefined
  const noPaths = await readMutableInputs(h.$)
  expect([noPaths.global.state, noPaths.project.state]).toEqual(['no-path', 'no-path'])
  h.env.get = async key => key === 'USERPROFILE' ? 'C:\\User' : '/home'
  const windows = await readMutableInputs(h.$, 'C:\\App')
  expect(windows.global.path).toBe('C:/User/.claude/quick-buttons.buttons.json')
  expect(windows.project.path).toBe('C:/App/.claude/quick-buttons.json')
})

test('fresh action snapshots bypass every display cache and preserve origin', async () => {
  const h = fixture()
  h.files.set(project, '{"buttons":[{"id":"a"}]}')
  const first = await readSnapshot(h.$, '/app')
  expect(first.entries[0]?.title).toBe('global')
  expect(first.project.has('a')).toBe(false)
  h.files.set(globalPath, 'denied')
  h.files.set(shipped, catalog('new'))
  h.files.set(project, '{"buttons":[{"id":"a","command":""}]}')
  const second = await readSnapshot(h.$, '/app')
  expect(second.entries[0]?.title).toBe('new')
  expect(second.entries[0]?.command).toBe('')
  expect(second.project.has('a')).toBe(true)
  expect(h.reads).toEqual([shipped, globalPath, project, shipped, globalPath, project])
  expect(resolveInputs([], await readMutableInputs(h.$, '/app')).reusable).toBe(false)
})

import { renderSnapshot } from './register'

for (const missing of [false, true]) test(`same inputs reuse snapshot, not mutable reads (missing global: ${missing})`, async () => {
  const h = fixture(), cache = cacheForApp()
  if (missing) h.files.delete(globalPath)
  const first = await renderSnapshot(h.$, cache)
  expect(await renderSnapshot(h.$, cache)).toBe(first)
  expect(h.reads).toEqual([shipped, globalPath, project, globalPath, project])
})

test('one slot A-B-A preserves old handler data and compares exact inputs', async () => {
  const h = fixture(), cache = cacheForApp()
  const load = () => renderSnapshot(h.$, cache)
  const a = await load()
  h.files.set(project, catalog('changed'))
  expect((await load()).entries[0]?.title).toBe('changed')
  expect(a.entries[0]?.title).toBe('project')
  h.files.set(project, catalog('project'))
  const again = await load()
  expect(again === a).toBe(false)
  h.files.set(project, catalog('project') + ' ')
  const spaced = await load()
  expect(spaced.bytes).toBe(btoa(catalog('project') + ' '))
  h.files.set(globalPath, catalog('global') + ' ')
  const other = await load()
  expect(other === spaced).toBe(false)
  h.env.get = async () => '/other'
  h.files.set('/other/.claude/quick-buttons.buttons.json', catalog('global') + ' ')
  expect((await load()) === other).toBe(false)
})

for (const path of [globalPath, project]) test(`recover mutable input ${path} without stale fallback`, async () => {
  const h = fixture(), cache = cacheForApp()
  if (path === globalPath) h.files.delete(project)
  const load = () => renderSnapshot(h.$, cache)
  const fallback = path === project ? 'global' : 'base'
  await load()
  for (const bad of ['denied', '{', '{}']) {
    h.files.set(path, bad)
    const failed = await load()
    expect(failed.entries[0]?.title).toBe(fallback)
    expect((await load()) === failed).toBe(false)
    h.files.set(path, catalog('fixed'))
    expect((await load()).entries[0]?.title).toBe('fixed')
  }
  h.files.delete(path)
  const absent = await load()
  expect(absent.entries[0]?.title).toBe(fallback)
  expect(await load()).toBe(absent)
  h.files.set(path, catalog('back'))
  expect((await load()).entries[0]?.title).toBe('back')
})

test('late read cannot evict newer snapshot', async () => {
  const h = fixture(), cache = cacheForApp(), hold = delayRead(h, project)
  const old = renderSnapshot(h.$, cache)
  await hold.entered
  h.files.set(project, catalog('changed'))
  const fresh = await renderSnapshot(h.$, cache)
  hold.release()
  expect((await old).entries[0]?.title).toBe('project')
  expect(fresh.entries[0]?.title).toBe('changed')
  expect(await renderSnapshot(h.$, cache)).toBe(fresh)
})

import { register } from './register'

for (const missing of [false, true]) test(`warm HUD and pane read only mutable inputs (missing global: ${missing})`, async ($, on) => {
  const calls: string[] = [], sent: string[] = []
  let global = catalog('global'), language = 'en'
  on('command.register', () => ({ value: { command: 'buttons-config' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', () => ({ value: '/home' }))
  on('fs.read', (_, e) => {
    const expected = e.path === project ? 'bytes' : 'text'
    calls.push(e.as === expected ? e.path : `unexpected ${e.as}: ${e.path}`)
    if (e.path === project) return { value: { base64: btoa('{"buttons":[{"id":"a"}]}') } }
    if (e.path === globalPath) {
      if (missing) throw Error('ENOENT')
      return { value: global }
    }
    return { value: e.path.endsWith('/buttons.json') ? catalog('base') : '{}' }
  })
  on('fs.list', () => { calls.push('list'); return { value: [] } })
  on('fs.stat', () => { calls.push('stat'); throw Error() })
  on('command.list', () => { calls.push('commands'); return { value: [] } })
  on('config.list', () => ({ value: [{ key: 'quick-buttons.language', value: language,
    label: 'Language', kind: 'choice', provider: { plugin: 'quick-buttons', tier: 'user' }, isLocked: false }] }))
  on('store.get', () => ({ value: undefined, version: 0 }))
  on('store.set', () => { calls.push('write'); return { value: { isSet: true, version: 1 } } })
  on('clock.now', () => ({ value: 10000000000 }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('prompt.submit', (_, e) => { sent.push(e.text); return { text: e.text, origin: e.origin } })
  await $.session.start({ cwd: '/app', surface: 'terminal', isInteractive: true })
  const hud = await $.ui.mount({ plugin: 'quick-buttons', component: 'AbovePrompt', surface: 'terminal',
    props: { view: {}, bodyColumns: 100, maxRows: 10, isWorking: false, isCollapsed: false, hasSurvey: false, scroll: { offset: 0, bodyRows: 10 } } })
  expect(calls.filter(p => p.endsWith('/locales.json')).length).toBe(1)
  await hud.press({ key: 'settings' })
  calls.length = 0
  const pane = await $.ui.mount({ plugin: 'quick-buttons', component: 'Pane', requestId: 'quick-buttons-settings', surface: 'terminal',
    props: { title: 'Settings', isFocused: true, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} } })
  expect(calls).toEqual([globalPath, project, 'list'])
  calls.length = 0
  await hud.redraw()
  expect(calls).toEqual([globalPath, project])
  expect(!!(await hud.find({ type: 'Button', key: 'catalog-button:a' }))).toBe(true)
  global = catalog('replacement')
  await hud.press({ key: 'catalog-button:a' })
  expect(sent).toEqual(missing ? ['base'] : [])
  language = 'ru'
  calls.length = 0
  await pane.redraw()
  expect(calls).toEqual([globalPath, project, 'list'])
  expect(!!(await pane.find({ type: 'Button', key: 'catalog-toggle:a' }))).toBe(true)
  expect(!!(await pane.find({ type: 'Text', text: /КНОПКИ/ }))).toBe(true)
  await pane.press({ key: 'catalog-toggle:a' })
  await hud.redraw()
  expect(!!(await hud.find({ type: 'Button', key: 'catalog-button:a' }))).toBe(false)
  await pane.unmount()
  await hud.unmount()
})

type Handler = ($: EngineInterface, e: object, next: () => Promise<string>) => Promise<unknown>
function captured() {
  let start!: Handler, open!: Handler, hud!: Handler, pane!: Handler
  register(((name: string, match: Handler | { component: string; requestId?: string }, fn: Handler) => {
    if (name === 'session.start' && typeof match === 'function') start = match
    if (name === 'command.run') open = fn
    if (name !== 'ui.render' || typeof match === 'function') return
    if (match.component === 'AbovePrompt') hud = fn
    if (match.requestId === 'quick-buttons-settings') pane = fn
  }) as unknown as Parameters<typeof register>[0], {})
  const h = fixture(), observed: string[] = []
  const state = { get: async (_: { key: string }) => ({ value: undefined, version: 0 }), set: async () => ({ isSet: true }) }
  const plugin = { root: '/mod' }
  Object.assign(h.fs, { list: async () => [] })
  Object.assign(h.$, { plugin, state, config: { list: async () => [] }, clock: { now: async () => 1e10 },
    store: { get: async (key: string) => { observed.push(key); return { value: undefined, version: 0 } }, set: async () => ({ isSet: true }) },
    command: { register: async () => {} }, ui: { resolve: () => ({ Box: 'Box', Button: 'Button', Text: 'Text', Select: 'Select' }), toast: () => {} } })
  const next = async () => 'next'
  return { ...h, observed, state, plugin, open: () => open(h.$, {}, next), start: (cwd = '/app') => start(h.$, { cwd }, next),
    render: (settings = false) => (settings ? pane : hud)(h.$, { props: { bodyColumns: 100 } }, next) }
}

for (const pane of [false, true]) test(`catalog keys never collide with controls (pane: ${pane})`, async () => {
  const h = captured()
  await h.start()
  const ids = ['sound', 'sound-toggle', 'a', 'a-toggle', 'lang', 'close', 'reset-all', 'constructor', 'catalog-button:sound', 'settings']
  const draw = async () => {
    h.files.set(project, JSON.stringify({ buttons: ids.map(id => ({ id, title: id, text: 'Send' })) }))
    const keys: string[] = []
    JSON.stringify(await h.render(pane), (name, value) => {
      if (name === 'key' && typeof value === 'string') keys.push(value)
      return value
    })
    expect(new Set(keys).size).toBe(keys.length)
    return keys.sort()
  }
  const keys = await draw()
  expect(keys.includes(pane ? 'sound-toggle' : 'sound')).toBe(true)
  for (const id of ids) {
    for (const prefix of pane ? ['catalog-row:', 'catalog-toggle:'] : ['catalog-button:']) {
      // A supplied settings entry retains its visibility row, never a HUD action.
      expect(keys.includes(prefix + id)).toBe(pane || id !== 'settings')
    }
  }
  ids.reverse()
  expect(await draw()).toEqual(keys)
})

for (const restart of ['same', 'other', 'root']) test(`late generation never draws or observes: ${restart}`, async () => {
  const h = captured()
  await h.start()
  const hold = delayRead(h, project), old = h.render()
  await hold.entered
  if (restart === 'root') {
    h.plugin.root = '/new'
    h.files.set('/new/buttons.json', catalog('new'))
    await h.render(true)
  } else await h.start(restart === 'same' ? '/app' : '/other')
  h.observed.length = 0
  hold.release()
  expect(await old).toBe('next')
  expect(h.observed).toEqual([])
})

for (const pane of [false, true]) test(`restart during last atom read suppresses old tree (pane: ${pane})`, async () => {
  const h = captured(), entered = gate(), resume = gate()
  await h.start()
  const get = h.state.get
  h.state.get = async ref => {
    if (ref.key === (pane ? 'soundChoice' : 'disabled')) { entered.release(); await resume.wait }
    return get(ref)
  }
  const old = h.render(pane)
  await entered.wait
  await h.start('/other')
  resume.release()
  expect(await old).toBe('next')
})

for (const pane of [false, true]) test(`delayed B is observed despite cached A (pane: ${pane})`, async () => {
  const h = captured()
  await h.start()
  await h.render()
  h.observed.length = 0
  h.files.set(project, catalog('changed'))
  const hold = delayRead(h, project), b = h.render(pane)
  await hold.entered
  h.files.set(project, catalog('project'))
  await h.render()
  expect(h.observed).toEqual([])
  hold.release()
  await b
  expect(h.observed.length > 0).toBe(true)
  h.observed.length = 0
  await h.render()
  expect(h.observed.length > 0).toBe(true)
})

test('warm renders still read the state keys that drive redraws', async () => {
  const h = captured(), keys: string[] = []
  const get = h.state.get
  h.state.get = ref => { keys.push(ref.key); return get(ref) }
  await h.start()
  await h.render()
  keys.length = 0
  await h.render()
  expect([...new Set(keys)].sort()).toEqual(['disabled', 'sound'])
  keys.length = 0
  await h.render(true)
  expect([...new Set(keys)].sort()).toEqual(['disabled', 'permissionRevision', 'sound', 'soundChoice'])
})

test('two registrations keep their own catalog', async () => {
  const a = captured(), b = captured()
  for (const [h, title] of [[a, 'FirstOnly'], [b, 'SecondOnly']] as const) {
    h.files.delete(globalPath)
    h.files.delete(project)
    h.files.set(shipped, catalog(title))
    await h.start()
    await h.render()
  }
  for (const [h, title] of [[a, 'FirstOnly'], [b, 'SecondOnly']] as const) {
    expect(JSON.stringify(await h.render()).includes(title)).toBe(true)
    expect(h.reads.filter(p => p === shipped || p === locales)).toEqual([locales, shipped])
  }
})

test('warm pane does not poll permissions', async () => {
  const h = captured()
  await h.start()
  await h.render(true)
  h.reads.length = h.observed.length = 0
  await h.render(true)
  expect(h.reads).toEqual([globalPath, project])
  expect(h.observed).toEqual([])
})

test('restart during a pane count suppresses the old tree', async () => {
  const h = captured(), entered = gate(), resume = gate()
  await h.start()
  await h.render()
  let first = true
  Object.assign(h.$.store, { get: async () => {
    if (first) {
      first = false
      entered.release()
      await resume.wait
    }
    return { value: undefined, version: 0 }
  } })
  const old = h.render(true)
  await entered.wait
  await h.start('/other')
  resume.release()
  expect(await old).toBe('next')
})

test('settings opening cannot cross a session restart', async () => {
  const h = captured(), opened: string[] = []
  Object.assign(h.$.ui, { open: async ({ id }: { id: string }) => {
    opened.push(id)
    return { isPlaced: true }
  } })
  await h.start()
  const hold = delayRead(h, project), old = h.open()
  await hold.entered
  await h.start('/other')
  await h.render()
  h.observed.length = 0
  hold.release()
  await old
  expect(opened).toEqual([])
  expect(h.observed).toEqual([])
})
