import { test, expect } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import { projectIds, normalizeCatalog, actionFor } from './catalog'
import { uiStringsFor } from './locales'
import { readSnapshot } from './register'

const bytes = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)))
const file = '/app/.claude/quick-buttons.json'
const config = JSON.stringify({ buttons: [{ id: 'a', title: 'Run', texts: { ru: 'Я' } }] })

test('project provenance survives duplicates and id-only additions', () => {
  for (const field of ['title', 'titles', 'text', 'texts', 'command']) {
    const ids = projectIds([
      { trust: 'trusted', entries: normalizeCatalog([{ id: 'a' }, { id: 'b' }]) },
      { trust: 'project', entries: normalizeCatalog([
        { id: 'b' }, { id: 'a', [field]: field.endsWith('s') ? { en: 'new' } : 'new' },
        { id: 'a' }, { id: 'c' }, { id: 'settings', text: 'ignored' },
      ]) },
    ])
    expect([...ids].sort()).toEqual(['a', 'c'])
  }
})

function fixture() {
  const files = new Map([[file, config]])
  const reads: string[] = []
  const fs = {
    read: async (path: string, opts?: { as: string }) => {
      reads.push(path)
      const value = files.get(path)
      if (value === undefined) throw new Error('ENOENT')
      return opts?.as === 'bytes' ? { base64: bytes(value) } : value
    },
  }
  const engine = { fs, plugin: { root: '/mod' }, env: { get: async () => '/home' } }
  return { files, reads, engine, $: engine as unknown as EngineInterface }
}

test('snapshot binds absolute path, original bytes and selected translation', async () => {
  const { $, reads, files } = fixture()
  files.set('/home/.claude/quick-buttons.buttons.json', '{"buttons":[{"id":"a","text":"base"}]}')
  const snap = await readSnapshot($, '/app')
  expect(snap.path).toBe(file)
  expect(snap.bytes).toBe(bytes(config))
  expect(reads.filter(r => r === file).length).toBe(1)
  expect(actionFor(snap, 'a', 'ru')).toEqual({ id: 'a', label: 'Run', project: true, kind: 'text', text: 'Я' })
  expect(actionFor(snap, 'a', 'en')?.text).toBe('base')
  files.set(file, config + ' ')
  expect((await readSnapshot($, '/app')).bytes).toBe(bytes(config + ' '))
  expect((await readSnapshot($, 'C:\\work\\app')).path).toBe('C:/work/app/.claude/quick-buttons.json')
  expect((await readSnapshot($, undefined)).status).toBe('unknown')
  files.set(file, '{')
  expect((await readSnapshot($, '/app')).status).toBe('invalid')
  files.delete(file)
  expect((await readSnapshot($, '/app')).status).toBe('absent')
})

import { checkCommand } from './register'

const md = '/app/.claude/commands/sample.md'
const skill = '/app/.claude/skills/sample/SKILL.md'
function commandFixture() {
  const f = fixture()
  f.files.set(md, 'first')
  const list = [{ name: 'sample', source: 'user' }]
  Object.assign(f.engine, { command: { list: async () => list } })
  Object.assign(f.engine.fs, { stat: async (path: string) => {
    if (path === '/app') return { kind: 'dir', realPath: path }
    if (!f.files.has(path)) throw new Error('ENOENT')
    return { kind: 'file', realPath: path, isLink: false }
  } })
  return { ...f, list }
}

test('ambiguous is not verified; invalid names, collisions and wrong sources are blocked', async () => {
  const { $, list, files, engine } = commandFixture()
  const decision = (raw = 'sample') => checkCommand($, '/app', raw)
  for (const raw of ['', '.', '..', 'a/b', 'a\\b', 'project:sample', 'Sample', 'other', 'sample/']) {
    expect((await decision(raw)).kind).toBe('blocked')
  }
  expect(await decision('sample one  two')).toEqual({ kind: 'once', name: 'sample', args: 'one  two', path: md, bytes: bytes('first') })
  files.set(md, 'changed')
  expect((await decision()).bytes).toBe(bytes('changed'))
  for (const source of ['plugin', 'builtin', 'mcp']) {
    list[0]!.source = source
    expect((await decision()).kind).toBe('blocked')
  }
  list[0]!.source = 'user'
  list.push(list[0]!)
  expect((await decision()).kind).toBe('blocked')
  list.pop()
  files.set(skill, 'skill')
  expect((await decision()).kind).toBe('blocked')
  files.delete(md)
  expect((await decision()).kind).toBe('once')
  files.delete(skill)
  files.set('/app/.claude/commands/sample/other.md', 'other')
  expect((await decision()).kind).toBe('blocked')
  Object.assign(engine.fs, { stat: async () => { throw new Error('denied') } })
  expect((await decision()).kind).toBe('blocked')
})

import { fingerprint, updatePermissions, countCurrent, type GrantKey } from './register'

const now = 10000000000
const ttl = 90 * 86400000
const key = (n: number): GrantKey => ({ pathDigest: n.toString(16).padStart(64, '0'), fileDigest: 'a'.repeat(64), id: 'a', actionDigest: 'b'.repeat(64) })
function memory() {
  let value: unknown, version = 0
  const store = {
    get: async () => ({ value, version }),
    set: async (_: string, next: unknown, opts: { ifVersion: number }) => {
      if (opts.ifVersion !== version) return { isSet: false }
      value = JSON.parse(JSON.stringify(next))
      version++
      return { isSet: true }
    },
  }
  const $ = { store } as unknown as EngineInterface
  return { $, store, data: () => JSON.stringify(value), corrupt: (bad: unknown) => { value = bad; version++ } }
}

test('one grant one action: path, bytes, label, text and ID are all bound', async () => {
  const snap = await readSnapshot(fixture().$, '/app')
  const action = { kind: 'text', id: '__proto__', label: 'Run', text: 'secret', project: true } as const
  const grant = (await fingerprint(snap, action))!
  expect(grant.id).toBe('__proto__')
  const mem = memory()
  const op = (k: GrantKey) => updatePermissions(mem.$, { kind: 'use', key: k }, now)
  expect((await updatePermissions(mem.$, { kind: 'save', key: grant, generation: 0 }, now)).kind).toBe('saved')
  for (const other of [
    await fingerprint({ ...snap, path: '/App/other' }, action),
    await fingerprint(snap, { ...action, id: 'b' }),
    await fingerprint(snap, { ...action, label: 'new' }),
    await fingerprint(snap, { ...action, text: 'новый' }),
  ]) expect((await op(other!)).kind).toBe('miss')
  expect((await op(grant)).kind).toBe('hit')
  expect((await op((await fingerprint({ ...snap, bytes: bytes(config + ' ') }, action))!)).kind).toBe('miss')
  expect((await op(grant)).kind).toBe('miss')
  expect(mem.data().includes('secret')).toBe(false)
  expect(mem.data().includes('/app')).toBe(false)
})

test('expiry and eviction: 90 days, future dates, LRU and byte cap', async () => {
  const m = memory()
  const save = (k: GrantKey, time = now) => updatePermissions(m.$, { kind: 'save', key: k, generation: 0 }, time)
  for (let i = 0; i <= 100; i++) await save(key(i), now + i)
  expect(await countCurrent(m.$, [key(0)], now + 101)).toBe(0)
  expect(await countCurrent(m.$, [key(1)], now)).toBe(0)
  expect(await countCurrent(m.$, [key(1)], now + ttl)).toBe(1)
  expect(await countCurrent(m.$, [key(1)], now + ttl + 1)).toBe(0)
  await save({ ...key(101), id: 'я'.repeat(90000) }, now + 102)
  await save({ ...key(102), id: 'я'.repeat(90000) }, now + 103)
  expect(new TextEncoder().encode(m.data()).length <= 262144).toBe(true)
  expect((await save({ ...key(103), id: 'я'.repeat(150000) }, now + 104)).kind).toBe('unavailable')
})

test('CAS cannot resurrect grants after reset or overwrite concurrent grants', async () => {
  const m = memory()
  const save = (n: number) => updatePermissions(m.$, { kind: 'save', key: key(n), generation: 0 }, now)
  await Promise.all([save(1), save(2)])
  expect(await countCurrent(m.$, [key(1), key(2)], now)).toBe(2)
  await updatePermissions(m.$, { kind: 'reset', pathDigest: key(1).pathDigest }, now)
  expect((await save(1)).kind).toBe('stale')
  expect(await countCurrent(m.$, [key(1), key(2)], now)).toBe(1)
  const sweep = () => updatePermissions(m.$, { kind: 'sweep' }, now)
  await sweep()
  const v = (await m.store.get()).version
  await sweep()
  expect((await m.store.get()).version).toBe(v)
  m.corrupt({ version: 5 })
  expect((await save(3)).kind).toBe('unavailable')
  expect((await updatePermissions(m.$, { kind: 'reset' }, now)).kind).toBe('revoked')
  m.store.set = async () => ({ isSet: false })
  expect((await updatePermissions(m.$, { kind: 'reset' }, now)).kind).toBe('unavailable')
})

import { press, confirm, preview, permissionSession, cancel } from './register'

function harness(mem = memory()) {
  const f = commandFixture()
  const sent: unknown[] = []
  const notices: string[] = []
  const state = permissionSession()
  const engine = Object.assign(f.engine, {
    clock: { now: async () => now }, store: mem.store,
    ui: { open: async () => ({ isPlaced: true }), close: async () => {}, toast: (s: string) => notices.push(s) },
    prompt: { submit: async (data: unknown) => sent.push(data) },
    config: { list: async () => [{ key: 'quick-buttons.language', value: 'en' }] },
  })
  Object.assign((engine as unknown as EngineInterface).command, { run: async (data: unknown) => sent.push(data) })
  const ui = uiStringsFor(undefined, 'en')
  const click = async () => press(f.$, state, await readSnapshot(f.$, '/app'), 'a', 'en', '/app', ui)
  const accept = (remember = false) => confirm(f.$, state, state.pending!.token, remember, '/app')
  return { ...f, engine, state, sent, notices, click, accept, mem }
}

test('no dispatch before consent; remember survives restart and double confirm sends once', async () => {
  const h = harness()
  await h.click()
  expect(h.sent.length).toBe(0)
  const token = h.state.pending!.token
  await Promise.all([h.accept(true), confirm(h.$, h.state, token, true, '/app')])
  expect(h.sent).toEqual([{ text: 'Run', asUser: true }])
  const other = harness(h.mem)
  await other.click()
  expect(other.sent).toEqual(h.sent)
  other.files.set(file, config + ' ')
  await other.click()
  expect(other.sent.length).toBe(1)
})

test('cancel, placement failure, changed file, language or revocation stop a pending request', async () => {
  const h = harness()
  await h.click()
  const stale = h.state.pending!.token
  cancel(h.state)
  await confirm(h.$, h.state, stale, true, '/app')
  await h.click()
  h.files.set(file, config + ' ')
  await h.accept()
  await h.click()
  h.engine.config.list = async () => [{ key: 'quick-buttons.language', value: 'ru' }]
  await h.accept()
  h.engine.config.list = async () => []
  await h.click()
  await updatePermissions(h.$, { kind: 'reset' }, now)
  await h.accept(true)
  h.engine.ui.open = async () => ({ isPlaced: false })
  await h.click()
  expect(h.state.pending).toBeUndefined()
  expect(h.sent).toEqual([])
})

test('project command only runs once with separate args, never falls back to text', async () => {
  const h = harness()
  h.files.set(file, '{"buttons":[{"id":"a","command":"sample one  two","text":"fallback"}]}')
  await h.click()
  expect(h.state.pending!.key).toBeUndefined()
  await h.accept()
  await h.click()
  h.files.set(md, 'changed')
  await h.accept()
  h.files.delete(md)
  await h.click()
  expect(h.sent).toEqual([{ command: 'sample', args: 'one  two' }])
})

test('write error warns and sends only the explicitly confirmed action', async () => {
  const h = harness()
  await h.click()
  h.mem.store.set = async () => { throw Error('unavailable') }
  await h.accept(true)
  await h.click()
  expect(h.notices.length > 0).toBe(true)
  expect(h.sent.length).toBe(1)
})

test('preview makes control and bidi characters visible and does not truncate', () => {
  const long = 'a'.repeat(1000)
  expect(preview(long + '\n\u202e\x1b')).toBe('"' + long + '\\n\\u202e\\u001b"')
})

test('HUD opens the actual consent pane before sending', async ($, on) => {
  const events: string[] = []
  on('command.register', () => ({ value: { command: 'buttons-config' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', () => ({ value: undefined }))
  on('fs.read', (_, e) => ({ value: e.path === file ? { base64: bytes(config) } : '{}' }))
  on('config.list', () => ({ value: [] }))
  on('store.get', () => ({ value: undefined, version: 0 }))
  on('store.set', () => ({ value: { isSet: true, version: 1 } }))
  on('clock.now', () => ({ value: now }))
  on('ui.open', (_, e) => { events.push(e.id); return { value: { isPlaced: true } } })
  on('ui.close', () => ({ value: undefined }))
  on('prompt.submit', (_, e) => { events.push(e.text); return { text: e.text, origin: e.origin } })
  await $.session.start({ cwd: '/app', surface: 'terminal', isInteractive: true })
  const hud = await $.ui.mount({ plugin: 'quick-buttons', component: 'AbovePrompt', surface: 'terminal',
    props: { view: {}, bodyColumns: 100, maxRows: 10, isWorking: false, isCollapsed: false, hasSurvey: false, scroll: { offset: 0, bodyRows: 10 } } })
  await hud.press({ key: 'a' })
  expect(events).toEqual(['quick-buttons-approval'])
  const pane = await $.ui.mount({ plugin: 'quick-buttons', component: 'Pane', requestId: 'quick-buttons-approval', surface: 'terminal',
    props: { title: 'Consent', isFocused: true, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} } })
  expect((await pane.find({ type: 'Text', text: /Run/ }))?.text).toBe('"Run"')
  await pane.press({ key: 'once' })
  expect(events).toEqual(['quick-buttons-approval', 'Run'])
  await pane.unmount()
  await hud.unmount()
})

import { observe, resetPermissions, refreshCount } from './register'

test('settings revoke only intended grants and require a second click for all', async () => {
  const h = harness()
  const ui = uiStringsFor(undefined, 'en')
  const snap = await readSnapshot(h.$, '/app')
  await h.click()
  await h.accept(true)
  await updatePermissions(h.$, { kind: 'save', key: key(2), generation: 0 }, now)
  await refreshCount(h.$, h.state, snap, 'en')
  expect(h.state.count).toBe(1)
  await resetPermissions(h.$, h.state, '/app', false, ui)
  expect(h.state.count).toBe(0)
  expect(await countCurrent(h.$, [key(2)], now)).toBe(1)
  await resetPermissions(h.$, h.state, '/app', true, ui)
  cancel(h.state)
  await resetPermissions(h.$, h.state, '/app', true, ui)
  expect(await countCurrent(h.$, [key(2)], now)).toBe(1)
  await resetPermissions(h.$, h.state, '/app', true, ui)
  expect(await countCurrent(h.$, [key(2)], now)).toBe(0)
})

for (const failing of [false, true]) {
  test(`observed A-B-A invalidates even if store write fails: ${failing}`, async () => {
    const h = harness()
    await h.click()
    await h.accept(true)
    const set = h.mem.store.set
    if (failing) h.mem.store.set = async () => { throw Error('unavailable') }
    h.files.set(file, config + ' ')
    await observe(h.$, h.state, await readSnapshot(h.$, '/app'), uiStringsFor(undefined, 'en'))
    h.mem.store.set = set
    h.files.set(file, config)
    await h.click()
    expect(h.sent.length).toBe(1)
    expect(h.state.suspended).toBe(failing)
  })
}

for (const fault of ['dir', 'link', 'outside', 'missing stat', 'unknown cwd', 'list failure', 'read failure']) {
  test(`command verification fails closed: ${fault}`, async () => {
    const h = commandFixture()
    const fs = h.$.fs
    const stat = fs.stat
    if (fault === 'missing stat') Object.assign(fs, { stat: undefined })
    if (fault === 'list failure') Object.assign(h.$.command, { list: async () => { throw Error('fail') } })
    if (fault === 'read failure') Object.assign(fs, { read: async () => { throw Error('fail') } })
    if (['dir', 'link', 'outside'].includes(fault)) Object.assign(fs, {
      stat: async (p: string) => p === md ? { kind: fault === 'dir' ? 'dir' : 'file', isLink: fault === 'link',
        realPath: fault === 'outside' ? '/other' : p } : stat(p),
    })
    expect((await checkCommand(h.$, fault === 'unknown cwd' ? undefined : '/app', 'sample')).kind).toBe('blocked')
  })
}

test('a stale HUD click observes version B before A returns', async () => {
  const h = harness()
  await h.click()
  await h.accept(true)
  const old = await readSnapshot(h.$, '/app')
  h.files.set(file, config + ' ')
  await press(h.$, h.state, old, 'a', 'en', '/app', uiStringsFor(undefined, 'en'))
  h.files.set(file, config)
  await h.click()
  expect(h.sent.length).toBe(1)
})

test('another plugin language cannot block the active button', async () => {
  const h = harness()
  h.engine.config.list = async () => [{ key: 'other.language', value: 'ru' }, { key: 'quick-buttons.language', value: 'en' }]
  await h.click()
  expect(h.state.pending?.action.id).toBe('a')
})

test('a trusted command reordered by ID dispatches without checking the project registry', async () => {
  const h = harness()
  h.files.set('/mod/buttons.json', '{"buttons":[{"id":"a","command":"ctx"}]}')
  h.files.set(file, '{"buttons":[{"id":"a"}]}')
  h.list.length = 0
  await h.click()
  expect(h.sent).toEqual([{ command: 'ctx' }])
  h.files.set(file, '{"buttons":[{"id":"a","title":"Click"},{"id":"a"}]}')
  await h.click()
  expect(h.sent.length).toBe(1)
  expect(h.state.pending).toBeUndefined()
})

test('failed reset suspends automatic use; a failed action is never retried', async () => {
  const h = harness()
  await h.click()
  await h.accept(true)
  h.mem.store.set = async () => { throw Error('unavailable') }
  await resetPermissions(h.$, h.state, '/app', false, uiStringsFor(undefined, 'en'))
  expect(h.state.suspended).toBe(true)
  await h.click()
  expect(h.sent.length).toBe(1)
  let attempts = 0
  h.engine.prompt.submit = async () => { attempts++; throw Error('failed') }
  await h.accept()
  expect(attempts).toBe(1)
})

function barrier() {
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  return { wait, release }
}

test('no automatic use of A while revocation for B is pending', async () => {
  const h = harness()
  await h.click()
  await h.accept(true)
  const entered = barrier(), resume = barrier()
  const set = h.mem.store.set
  h.mem.store.set = async (...args) => {
    h.mem.store.set = set
    entered.release()
    await resume.wait
    return set(...args)
  }
  h.files.set(file, config + ' ')
  const revoking = observe(h.$, h.state, await readSnapshot(h.$, '/app'), uiStringsFor(undefined, 'en'))
  await entered.wait
  h.files.set(file, config)
  await h.click()
  resume.release()
  await revoking
  expect(h.sent.length).toBe(1)
})

test('observing B while the first approval of A is being stored cancels it', async () => {
  const h = harness()
  await h.click()
  const entered = barrier(), resume = barrier()
  const set = h.mem.store.set
  h.mem.store.set = async (...args) => {
    h.mem.store.set = set
    entered.release()
    await resume.wait
    return set(...args)
  }
  const saving = h.accept(true)
  await entered.wait
  h.files.set(file, config + ' ')
  await observe(h.$, h.state, await readSnapshot(h.$, '/app'), uiStringsFor(undefined, 'en'))
  resume.release()
  await saving
  expect(h.sent).toEqual([])
  const next = harness(h.mem)
  await next.click()
  expect(next.sent).toEqual([])
})

test('revocation winning the final CAS is not a storage outage', async () => {
  const h = harness()
  await h.click()
  let attempts = 0
  h.mem.store.set = async () => {
    if (++attempts === 3) h.mem.corrupt({ version: 1, generation: 1, lastSweepAt: 0, projects: [] })
    return { isSet: false }
  }
  await h.accept(true)
  expect(attempts).toBe(3)
  expect(h.sent).toEqual([])
})

for (const inherited of [true, false]) {
  test(`empty project command is blocked without fallback, inherited=${inherited}`, async () => {
    const h = harness()
    if (inherited) h.files.set('/mod/buttons.json', '{"buttons":[{"id":"a","command":"ctx"}]}')
    h.files.set(file, JSON.stringify({ buttons: [{ id: 'a', command: '', text: inherited ? undefined : 'fallback' }, { id: 'a' }] }))
    await h.click()
    expect(h.sent).toEqual([])
    expect(h.state.pending).toBeUndefined()
    expect(h.notices).toEqual([uiStringsFor(undefined, 'en').blocked])
  })
}

import { createRenderCache, renderSnapshot } from './register'

test('cached A cannot restore a grant after a stale click observes B', async () => {
  const h = harness(), cache = createRenderCache('/mod', '/app'), ui = uiStringsFor(undefined, 'en')
  h.files.set('/mod/buttons.json', '{"buttons":[]}')
  const a = await renderSnapshot(h.$, cache)
  await observe(h.$, h.state, a, ui)
  const click = () => press(h.$, h.state, a, 'a', 'en', '/app', ui)
  await click()
  await h.accept(true)
  expect(h.sent.length).toBe(1)
  h.files.set(file, config + ' ')
  await click()
  h.files.set(file, config)
  const again = await renderSnapshot(h.$, cache)
  expect(again).toBe(a)
  await observe(h.$, h.state, again, ui)
  await click()
  expect(h.sent.length).toBe(1)
  expect(h.state.pending?.action.id).toBe('a')
  h.files.set(file, config + ' ')
  await observe(h.$, h.state, await renderSnapshot(h.$, cache), ui)
  expect(h.state.pending).toBeUndefined()
})

test('a cached trusted button never executes a changed shipped command', async () => {
  const h = harness(), cache = createRenderCache('/mod', '/app')
  h.files.set(file, '{"buttons":[{"id":"a"}]}')
  h.files.set('/mod/buttons.json', '{"buttons":[{"id":"a","command":"ctx"}]}')
  const shown = await renderSnapshot(h.$, cache)
  h.files.set('/mod/buttons.json', '{"buttons":[{"id":"a","command":"other"}]}')
  expect(await renderSnapshot(h.$, cache)).toBe(shown)
  await press(h.$, h.state, shown, 'a', 'en', '/app', uiStringsFor(undefined, 'en'))
  expect(h.sent).toEqual([])
})

test('closing another session does not consume a pending approval', async () => {
  const a = harness(), b = harness(a.mem)
  await a.click()
  expect(b.state.pending).toBeUndefined()
  cancel(b.state)
  await a.accept()
  expect(a.sent).toEqual([{ text: 'Run', asUser: true }])
  expect(b.sent).toEqual([])
})
