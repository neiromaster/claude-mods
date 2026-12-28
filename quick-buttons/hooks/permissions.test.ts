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
function newSave(key: GrantKey) {
  return { kind: 'save' as const, key, generation: 0, prior: null, owner: crypto.randomUUID() }
}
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
  expect((await updatePermissions(mem.$, newSave(grant), now)).kind).toBe('saved')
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
  const save = (k: GrantKey, time = now) => updatePermissions(m.$, newSave(k), time)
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
  const save = (n: number) => updatePermissions(m.$, newSave(key(n)), now)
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
    state: { get: async () => ({ value: 0, version: 0 }), set: async () => ({ isSet: true, version: 1 }) },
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

for (const change of ['replace', 'space', 'invalid', 'missing', 'denied', 'hud', 'once', 'cancel', 'redraw', 'language', 'close', 'compensate']) {
  test(`consent and settings observe file transitions: ${change}`, async ($, on) => {
    const mem = memory()
    let data = config, language = 'en'
    const events: string[] = []
    on('command.register', () => ({ value: { command: 'buttons-config' } }))
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('env.get', () => ({ value: undefined }))
    on('fs.read', (_, e) => {
      if (e.path === file && !data) throw Error(change === 'missing' ? 'ENOENT' : 'EACCES')
      return { value: e.path === file ? { base64: bytes(data) } : '{}' }
    })
    on('config.list', () => ({ value: [{ key: 'quick-buttons.language', label: 'Language', kind: 'choice',
      provider: { plugin: 'quick-buttons', tier: 'user' }, isLocked: false, value: language }] }))
    on('store.get', (_, e) => e.key === 'buttonPermissions.v1' ? mem.store.get() : { value: undefined, version: 0 })
    on('store.set', async (_, e) => {
      const result = await mem.store.set(e.key, e.value, { ifVersion: e.ifVersion! })
      return { value: { ...result, version: (await mem.store.get()).version } }
    })
    on('clock.now', () => ({ value: now }))
    on('ui.open', (_, e) => { events.push(e.id); return { value: { isPlaced: true } } })
    on('ui.close', () => ({ value: undefined }))
    on('prompt.submit', (_, e) => { events.push(e.text); return { text: e.text, origin: e.origin } })
    await $.session.start({ cwd: '/app', surface: 'terminal', isInteractive: true })
    const hud = await $.ui.mount({ plugin: 'quick-buttons', component: 'AbovePrompt', surface: 'terminal',
      props: { view: {}, bodyColumns: 100, maxRows: 10, isWorking: false, isCollapsed: false, hasSurvey: false, scroll: { offset: 0, bodyRows: 10 } } })
    await hud.press({ key: 'catalog-button:a' })
    expect(events).toEqual(['quick-buttons-approval'])
    const pane = await $.ui.mount({ plugin: 'quick-buttons', component: 'Pane', requestId: 'quick-buttons-approval', surface: 'terminal',
      props: { title: 'Consent', isFocused: true, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} } })
    expect((await pane.find({ type: 'Text', text: /Run/ }))?.text).toBe('"Run"')
    if (change === 'compensate') {
      const entered = barrier(), resume = barrier(), set = mem.store.set
      mem.store.set = async (...args) => {
        mem.store.set = set
        const result = await set(...args)
        entered.release()
        await resume.wait
        return result
      }
      const saving = pane.press({ key: 'remember' })
      await entered.wait
      await hud.press({ key: 'settings' })
      const settings = await $.ui.mount({ plugin: 'quick-buttons', component: 'Pane', requestId: 'quick-buttons-settings', surface: 'terminal',
        props: { title: 'Settings', isFocused: true, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} } })
      const count = () => settings.find({ type: 'Text', text: /Project approvals/ })
      try {
        expect((await count())?.text).toBe('Project approvals: 1')
      } finally {
        resume.release()
        await saving
      }
      expect((await count())?.text).toBe('Project approvals: 0')
      await settings.unmount()
      await pane.unmount()
      await hud.unmount()
      return
    }
    if (change === 'cancel' || change === 'redraw' || change === 'close') {
      const entered = barrier(), resume = barrier(), set = mem.store.set
      mem.store.set = async (...args) => {
        mem.store.set = set
        entered.release()
        await resume.wait
        return set(...args)
      }
      const saving = pane.press({ key: 'remember' })
      await entered.wait
      try {
        if (change === 'redraw') {
          await pane.redraw()
          expect(!!await pane.find({ type: 'Button', key: 'remember' })).toBe(false)
        }
        if (change === 'close') {
          const settings = await $.ui.mount({ plugin: 'quick-buttons', component: 'Pane', requestId: 'quick-buttons-settings', surface: 'terminal',
            props: { title: 'Settings', isFocused: true, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} } })
          await settings.press({ key: 'close' })
          await settings.unmount()
        } else await pane.press({ key: 'cancel' })
      } finally {
        resume.release()
        await saving
      }
      await hud.press({ key: 'catalog-button:a' })
      expect(events).toEqual(['quick-buttons-approval', 'quick-buttons-approval'])
      await pane.unmount()
      await hud.unmount()
      return
    }
    await pane.press({ key: change === 'once' ? 'once' : 'remember' })
    expect(events).toEqual(['quick-buttons-approval', 'Run'])
    await pane.unmount()
    if (change !== 'once') {
      await hud.press({ key: 'catalog-button:a' })
      expect(events).toEqual(['quick-buttons-approval', 'Run', 'Run'])
      await hud.press({ key: 'settings' })
      const settings = await $.ui.mount({ plugin: 'quick-buttons', component: 'Pane', requestId: 'quick-buttons-settings', surface: 'terminal',
        props: { title: 'Settings', isFocused: true, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} } })
      const count = async (n: number) => expect(!!await settings.find({ type: 'Text', text: new RegExp(': ' + n + '$') })).toBe(true)
      await count(1)
      if (change === 'language') {
        language = 'ru'
        await settings.redraw()
        await count(0)
        language = 'en'
        await settings.redraw()
        await count(1)
      }
      data = change === 'space' ? config + ' ' : change === 'invalid' ? '{' :
        change === 'missing' || change === 'denied' ? '' : '{"buttons":[{"id":"b","title":"Other"}]}'
      if (change === 'hud') await hud.redraw()
      await settings.redraw()
      if (change === 'replace') expect(!!await settings.find({ type: 'Button', key: 'catalog-toggle:b' })).toBe(true)
      data = config
      await hud.redraw()
      await hud.press({ key: 'catalog-button:a' })
      expect(events.slice(-1)).toEqual(['quick-buttons-approval'])
      await count(0)
      await settings.unmount()
    }
    await hud.unmount()
  })
}

import { observe, resetPermissions, refreshCount } from './register'

test('settings revoke only intended grants and require a second click for all', async () => {
  const h = harness()
  const ui = uiStringsFor(undefined, 'en')
  const snap = await readSnapshot(h.$, '/app')
  await h.click()
  await h.accept(true)
  await updatePermissions(h.$, newSave(key(2)), now)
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

test('late count cannot undo reset', async () => {
  const h = harness(), entered = barrier(), resume = barrier()
  await h.click()
  await h.accept(true)
  const get = h.mem.store.get
  h.mem.store.get = async () => {
    h.mem.store.get = get
    const result = await get()
    entered.release()
    await resume.wait
    return result
  }
  const counting = refreshCount(h.$, h.state, await readSnapshot(h.$, '/app'), 'en')
  await entered.wait
  await resetPermissions(h.$, h.state, '/app', false, uiStringsFor(undefined, 'en'))
  resume.release()
  await counting
  expect(h.state.count).toBe(0)
})

const storedGrant = (m: ReturnType<typeof memory>) => JSON.parse(m.data()).projects[0].grants[0]

test('native grants have distinct owners at equal times and keep them on retry and use', async () => {
  const a = harness(), b = harness(), owners: string[] = []
  await a.click()
  await b.click()
  const set = a.mem.store.set
  a.mem.store.set = async (...args) => {
    owners.push(JSON.parse(JSON.stringify(args[1])).projects[0].grants[0].owner)
    return owners.length === 1 ? { isSet: false } : set(...args)
  }
  await a.accept(true)
  await b.accept(true)
  const owner = storedGrant(a.mem).owner
  expect(typeof owner).toBe('string')
  expect(owners).toEqual([owner, owner])
  expect(owner === storedGrant(b.mem).owner).toBe(false)
  await a.click()
  expect(storedGrant(a.mem).owner).toBe(owner)
})

for (const language of ['en', 'ru']) test(`concurrent approval before save wins: ${language}`, async () => {
  const a = harness(), b = harness(a.mem)
  await a.click()
  b.engine.config.list = async () => [{ key: 'quick-buttons.language', value: language }]
  await press(b.$, b.state, await readSnapshot(b.$, '/app'), 'a', language, '/app', uiStringsFor(undefined, language))
  await a.accept(true)
  const after = a.mem.data()
  await b.accept(true)
  expect(b.sent).toEqual([])
  expect(a.mem.data()).toBe(after)
})

test('legacy grants work and can be replaced after language change; malformed owners fail closed', async () => {
  const h = harness()
  await h.click()
  await h.accept(true)
  const book = JSON.parse(h.mem.data())
  delete book.projects[0].grants[0].owner
  h.mem.corrupt(book)
  await h.click()
  expect(h.sent.length).toBe(2)
  h.engine.config.list = async () => [{ key: 'quick-buttons.language', value: 'ru' }]
  await press(h.$, h.state, await readSnapshot(h.$, '/app'), 'a', 'ru', '/app', uiStringsFor(undefined, 'ru'))
  await h.accept(true)
  expect(h.sent[2]).toEqual({ text: 'Я', asUser: true })
  book.projects[0].grants[0].owner = 'bad'
  h.mem.corrupt(book)
  const next = harness(h.mem)
  await next.click()
  expect(next.sent).toEqual([])
  expect(next.state.pending?.key).toBeUndefined()
})

function rollback(save: ReturnType<typeof newSave>) {
  return { kind: 'rollback' as const, key: save.key, owner: save.owner }
}

test('rollback removes its owner only, even after use and a competing write', async () => {
  const m = memory(), target = newSave(key(1)), other = { ...key(1), id: 'b' }
  await updatePermissions(m.$, target, now)
  await updatePermissions(m.$, newSave(other), now)
  await updatePermissions(m.$, { kind: 'use', key: target.key }, now + 1)
  const set = m.store.set
  m.store.set = async (...args) => {
    m.store.set = set
    await updatePermissions(m.$, newSave(key(2)), now + 1)
    return set(...args)
  }
  expect((await updatePermissions(m.$, rollback(target), now + 1)).kind).toBe('revoked')
  expect(await countCurrent(m.$, [target.key], now + 1)).toBe(0)
  expect(await countCurrent(m.$, [other, key(2)], now + 1)).toBe(2)
  expect(JSON.parse(m.data()).generation).toBe(0)
})

for (const change of ['owner', 'action', 'file', 'project reset', 'reset', 'legacy']) {
  test(`rollback leaves independent state untouched: ${change}`, async () => {
    const m = memory(), first = newSave(key(1))
    await updatePermissions(m.$, first, now)
    const book = JSON.parse(m.data()), project = book.projects[0], grant = project.grants[0]
    if (change.endsWith('reset')) {
      await updatePermissions(m.$, { kind: 'reset', pathDigest: change === 'reset' ? undefined : key(1).pathDigest }, now)
    } else {
      if (change === 'owner') grant.owner = crypto.randomUUID()
      if (change === 'action') grant.actionDigest = 'c'.repeat(64)
      if (change === 'file') project.fileDigest = 'c'.repeat(64)
      if (change === 'legacy') delete grant.owner
      m.corrupt(book)
    }
    const before = await m.store.get()
    expect((await updatePermissions(m.$, rollback(first), now)).kind).toBe('miss')
    expect(await m.store.get()).toEqual(before)
  })
}

test('rollback stops after three conflicts and refuses corrupt storage', async () => {
  const m = memory(), target = newSave(key(1))
  await updatePermissions(m.$, target, now)
  let attempts = 0
  m.store.set = async () => { attempts++; return { isSet: false } }
  expect((await updatePermissions(m.$, rollback(target), now)).kind).toBe('unavailable')
  expect(attempts).toBe(3)
  m.corrupt({ version: 5 })
  expect((await updatePermissions(m.$, rollback(target), now)).kind).toBe('unavailable')
  expect(attempts).toBe(3)
})

for (const huge of [true, false]) test(`rollback does not restore evictions or remove neighbours: large=${huge}`, async () => {
  const m = memory(), size = huge ? 2 : 101
  const saves = Array.from({ length: size }, (_, i) => newSave({ ...key(i), id: huge ? 'я'.repeat(80000) : 'a' }))
  for (const [i, save] of saves.entries()) await updatePermissions(m.$, save, now + i)
  const last = saves[size - 1]!
  expect(await countCurrent(m.$, [saves[0]!.key], now + size)).toBe(0)
  expect((await updatePermissions(m.$, rollback(last), now + size)).kind).toBe('revoked')
  expect(await countCurrent(m.$, saves.map(s => s.key), now + size)).toBe(size - 2)
  expect(await countCurrent(m.$, [saves[0]!.key, last.key], now + size)).toBe(0)
})

for (const timing of ['before write', 'before response', 'lost response', 'conflict', 'rollback failure']) {
  test(`cancel during first save: ${timing}`, async () => {
    const h = harness(), entered = barrier(), resume = barrier()
    await h.click()
    const set = h.mem.store.set
    let writes = 0
    h.mem.store.set = async (...args) => {
      writes++
      if (writes !== 1) {
        if (timing === 'rollback failure') throw Error('offline')
        return set(...args)
      }
      if (timing !== 'before write' && timing !== 'conflict') await set(...args)
      entered.release()
      await resume.wait
      if (timing === 'lost response') throw Error('lost')
      if (timing === 'before write') return set(...args)
      return { isSet: timing !== 'conflict' }
    }
    const saving = h.accept(true)
    await entered.wait
    cancel(h.state)
    resume.release()
    await saving
    expect(h.sent).toEqual([])
    expect(h.state.busy).toBe(false)
    if (timing === 'conflict') expect(writes).toBe(1)
    if (timing === 'rollback failure') {
      expect(h.state.suspended).toBe(true)
      expect(h.notices).toEqual(['Permission may have been saved. Reset project permissions in settings.'])
      await h.click()
      expect(h.sent).toEqual([])
      h.mem.store.set = set
      await resetPermissions(h.$, h.state, '/app', false, uiStringsFor(undefined, 'en'))
      expect(h.state.suspended).toBe(false)
    }
    const next = harness(h.mem)
    await next.click()
    expect(next.sent).toEqual([])
    expect(!!next.state.pending).toBe(true)
    await h.click()
    expect(!!h.state.pending).toBe(true)
  })
}

test('cancel during final save read never writes', async () => {
  const h = harness()
  await h.click()
  const get = h.mem.store.get
  let reads = 0
  h.mem.store.get = async () => {
    if (++reads === 2) cancel(h.state)
    return get()
  }
  await h.accept(true)
  expect(reads).toBe(2)
  expect((await get()).version).toBe(0)
  expect(h.sent).toEqual([])
})

for (const outcome of ['saved', 'reset', 'offline']) test(`lost save response reconciles ${outcome}`, async () => {
  const h = harness()
  await h.click()
  const set = h.mem.store.set
  h.mem.store.set = async (...args) => {
    h.mem.store.set = set
    await set(...args)
    if (outcome === 'reset') await updatePermissions(h.$, { kind: 'reset' }, now)
    if (outcome === 'offline') h.mem.store.get = async () => { throw Error('offline') }
    throw Error('lost')
  }
  await h.accept(true)
  expect(h.sent.length).toBe(outcome === 'saved' ? 1 : 0)
  expect(h.state.suspended).toBe(outcome === 'offline')
  if (outcome === 'saved') expect(h.notices).toEqual([])
})

test('cancelling a replacement does not resurrect the previous language', async () => {
  const h = harness()
  await h.click()
  await h.accept(true)
  h.engine.config.list = async () => [{ key: 'quick-buttons.language', value: 'ru' }]
  await press(h.$, h.state, await readSnapshot(h.$, '/app'), 'a', 'ru', '/app', uiStringsFor(undefined, 'ru'))
  const set = h.mem.store.set
  h.mem.store.set = async (...args) => {
    h.mem.store.set = set
    cancel(h.state)
    return set(...args)
  }
  await h.accept(true)
  expect(JSON.parse(h.mem.data()).projects).toEqual([])
  const next = harness(h.mem)
  await next.click()
  expect(next.sent).toEqual([])
})

test('stale cancel cannot consume a new request', async () => {
  const h = harness()
  await h.click()
  const token = h.state.pending!.token
  cancel(h.state)
  await h.click()
  cancel(h.state, token)
  expect(!!h.state.pending).toBe(true)
  await h.accept()
  expect(h.sent.length).toBe(1)
})

test('close after submit starts keeps the grant', async () => {
  const h = harness(), entered = barrier(), resume = barrier()
  await h.click()
  const submit = h.engine.prompt.submit
  h.engine.prompt.submit = async data => {
    entered.release()
    await resume.wait
    return submit(data)
  }
  const sending = h.accept(true)
  await entered.wait
  cancel(h.state)
  resume.release()
  await sending
  expect(h.sent.length).toBe(1)
  const other = harness(h.mem)
  await other.click()
  expect(other.sent.length).toBe(1)
})

test('failed reset clears previously shown approval count', async () => {
  const h = harness()
  await h.click()
  await h.accept(true)
  await refreshCount(h.$, h.state, await readSnapshot(h.$, '/app'), 'en')
  expect(h.state.count).toBe(1)
  h.mem.store.set = async () => { throw Error('offline') }
  await resetPermissions(h.$, h.state, '/app', false, uiStringsFor(undefined, 'en'))
  expect(h.state.count).toBe(0)
})

test('lost CAS response with a competing file cannot fall back to one-off', async () => {
  const h = harness()
  await h.click()
  const competing = { ...h.state.pending!.key!, fileDigest: 'f'.repeat(64) }
  const set = h.mem.store.set
  h.mem.store.set = async () => {
    h.mem.store.set = set
    await updatePermissions(h.$, newSave(competing), now)
    throw Error('lost response')
  }
  await h.accept(true)
  expect(h.sent).toEqual([])
  expect(await countCurrent(h.$, [competing], now)).toBe(1)
})
