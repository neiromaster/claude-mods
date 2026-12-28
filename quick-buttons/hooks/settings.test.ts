import { test, expect } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import { uiStringsFor } from './locales'
import { saveSetting } from './register'

function gate() {
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  return { wait, release }
}

function memory(disk: Record<string, unknown> = {}) {
  const versions = new Map<string, number>()
  const writes: string[] = []
  const store = {
    async get(key: string, opts?: { isVersioned: boolean }) {
      const value = disk[key] === undefined ? undefined : JSON.parse(JSON.stringify(disk[key]))
      return opts?.isVersioned ? { value, version: versions.get(key) ?? 0 } : value
    },
    async set(key: string, value: unknown, opts?: { ifVersion: number }) {
      writes.push(key)
      const version = versions.get(key) ?? 0
      if (opts && opts.ifVersion !== version) return { isSet: false, version }
      disk[key] = JSON.parse(JSON.stringify(value))
      versions.set(key, version + 1)
      return { isSet: true, version: version + 1 }
    },
  }
  return { store, writes, disk }
}

function client(m = memory()) {
  const atoms: Record<string, unknown> = {}
  const notices: string[] = []
  const state = {
    async get({ key }: { key: string }) { return { value: atoms[key], version: 0 } },
    async set({ key }: { key: string }, value: unknown) {
      atoms[key] = value
      return { isSet: true, version: 1 }
    },
  }
  const $ = { store: m.store, state, ui: { toast: (msg: string) => notices.push(msg) } } as unknown as EngineInterface
  return { ...m, $, atoms, notices, state }
}

function holdWrite(m: ReturnType<typeof memory>) {
  const entered = gate(), resume = gate()
  const set = m.store.set
  m.store.set = async (...args) => {
    m.store.set = set
    entered.release()
    await resume.wait
    return set(...args)
  }
  return { entered: entered.wait, resume: resume.release }
}

test('visibility writes from two sessions preserve both IDs', async () => {
  const m = memory(), a = client(m), b = client(m)
  const hold = holdWrite(m)
  const first = saveSetting(a.$, hide('a'))
  await hold.entered
  await saveSetting(b.$, hide('b'))
  hold.resume()
  await first
  expect(m.disk.disabled).toEqual({ a: true, b: true })
})

function hide(id: string, value = true) { return { key: 'disabled' as const, id, value } }

for (const other of [true, false]) {
  test(`conflicting writes apply explicit visibility target after retry, other=${other}`, async () => {
    const m = memory(), hold = holdWrite(m)
    const first = saveSetting(client(m).$, hide('x'))
    await hold.entered
    await saveSetting(client(m).$, hide('x', other))
    hold.resume()
    await first
    expect(m.disk.disabled).toEqual({ x: true })
  })
}

test('visibility preserves unknown fields and treats prototype names as own data', async () => {
  const h = client(memory({ disabled: { foreign: true, extra: { a: 1 } } }))
  for (const id of ['__proto__', 'constructor', 'toString']) await saveSetting(h.$, hide(id))
  expect(h.disk.disabled).toEqual({ foreign: true, extra: { a: 1 }, ['__proto__']: true, constructor: true, toString: true })
  h.disk.disabled = []
  expect((await saveSetting(h.$, hide('x'))).status).toBe('failed')
  expect(h.disk.disabled).toEqual([])
  h.disk.sound = 'bad'
  await saveSetting(h.$, { key: 'sound', value: false })
  expect(h.disk.sound).toBe(false)
})

test('three conflicts reconcile the actual value; exceptions never retry blindly', async () => {
  const h = client()
  let attempts = 0
  h.store.set = async () => ({ isSet: false, version: ++attempts })
  expect((await saveSetting(h.$, hide('x'))).status).toBe('failed')
  expect(attempts).toBe(3)
  h.store.set = async () => { attempts++; h.disk.disabled = { x: true }; throw Error() }
  expect((await saveSetting(h.$, hide('x'))).status).toBe('saved')
  expect(attempts).toBe(4)
  h.store.set = async () => { attempts++; throw Error() }
  expect((await saveSetting(h.$, hide('y'))).status).toBe('failed')
  expect(attempts).toBe(5)
  h.store.get = async () => { throw Error() }
  expect((await saveSetting(h.$, hide('y'))).status).toBe('unknown')
  expect(attempts).toBe(5)
})

import { createSettingsSession, enqueueSetting } from './register'
const ui = uiStringsFor(undefined, 'en')

for (const clicks of [2, 3]) {
  test(`${clicks} sound clicks update both the live atom and disk in order`, async () => {
    const h = client(), session = createSettingsSession(), hold = holdWrite(h)
    const click = () => enqueueSetting(h.$, session, { key: 'sound' }, ui)
    const jobs = [click()]
    await hold.entered
    while (jobs.length < clicks) jobs.push(click())
    await session.rendered
    expect(h.atoms.sound).toBe(clicks === 2)
    expect(h.disk.sound).toBeUndefined()
    hold.resume()
    await Promise.all(jobs)
    expect(h.disk.sound).toBe(clicks === 2)
    expect(h.atoms.sound).toBe(h.disk.sound)
  })
}

test('rollback removes only failed intent and the queue survives errors', async () => {
  const h = client(), session = createSettingsSession(), set = h.store.set
  h.store.set = async () => { h.store.set = set; throw Error('private') }
  const click = (id: string) => enqueueSetting(h.$, session, { key: 'disabled', id }, ui)
  await Promise.all([click('a'), click('b')])
  expect(h.notices).toEqual([ui.saveFailed])
  expect(h.atoms.disabled).toEqual({ b: true })
  await click('c')
  expect(h.disk.disabled).toEqual({ b: true, c: true })
  const other = createSettingsSession()
  await enqueueSetting(client().$, other, { key: 'sound' }, ui)
  expect(session.view.sound).toBe(true)
})

test('failed atom publication cannot repeat or roll back a successful write', async () => {
  const h = client(), s = createSettingsSession()
  h.state.set = async () => { throw Error() }
  await enqueueSetting(h.$, s, { key: 'sound' }, ui)
  expect(h.disk.sound).toBe(false)
  expect(h.writes).toEqual(['sound'])
  expect(h.notices.includes(ui.displayFailed)).toBe(true)
})

import { refreshSettings } from './register'

test('late initial read cannot replace a completed click', async () => {
  const h = client(), s = createSettingsSession(), resume = gate(), started = gate()
  const get = h.store.get
  h.store.get = async (key, opts) => {
    const old = await get(key, opts)
    if (key === 'disabled') {
      h.store.get = get
      started.release()
      await resume.wait
    }
    return old
  }
  const loading = refreshSettings(h.$, s, ui)
  await started.wait
  await enqueueSetting(h.$, s, { key: 'disabled', id: 'a' }, ui)
  resume.release()
  await loading
  expect(h.atoms.disabled).toEqual({ a: true })
})

test('late write acknowledgement preserves newer visibility read on reopen', async () => {
  const m = memory(), a = client(m), b = client(m), s = createSettingsSession()
  const committed = gate(), resume = gate(), set = m.store.set
  m.store.set = async (...args) => {
    m.store.set = set
    const result = await set(...args)
    committed.release()
    await resume.wait
    return result
  }
  const first = enqueueSetting(a.$, s, { key: 'disabled', id: 'a' }, ui)
  await committed.wait
  await saveSetting(b.$, hide('b'))
  await refreshSettings(a.$, s, ui)
  expect(a.atoms.disabled).toEqual({ a: true, b: true })
  resume.release()
  await first
  expect(a.atoms.disabled).toEqual({ a: true, b: true })
  expect(m.writes).toEqual(['disabled', 'disabled'])
})

test('refresh reconciles two windows and a restart without writing defaults', async () => {
  const m = memory({ disabled: { foreign: true, bad: 2 }, soundChoice: '', sound: 0 })
  const a = client(m), b = client(m), s = createSettingsSession()
  await refreshSettings(a.$, s, ui)
  expect(a.atoms).toEqual({ disabled: { foreign: true }, sound: true, soundChoice: 'chime' })
  expect(m.writes).toEqual([])
  await saveSetting(b.$, hide('b'))
  const get = m.store.get
  m.store.get = async (key, opts) => { if (key === 'disabled') throw Error(); return get(key, opts) }
  m.disk.sound = false
  m.disk.soundChoice = 'bell'
  await refreshSettings(a.$, s, ui)
  expect(a.atoms).toEqual({ disabled: { foreign: true }, sound: false, soundChoice: 'bell' })
  m.store.get = get
  await refreshSettings(a.$, s, ui)
  await refreshSettings(b.$, createSettingsSession(), ui)
  expect(a.atoms.disabled).toEqual({ foreign: true, b: true })
  expect(a.atoms).toEqual(b.atoms)
  expect(m.writes).toEqual(['disabled'])
})

for (const readFails of [false, true]) test(`refresh repairs failed display (read fails: ${readFails})`, async () => {
  const h = client(), s = createSettingsSession(), set = h.state.set
  await refreshSettings(h.$, s, ui)
  h.state.set = async () => { throw Error() }
  await enqueueSetting(h.$, s, { key: 'sound' }, ui)
  expect(h.atoms.sound).toBe(true)
  h.state.set = set
  const get = h.store.get
  if (readFails) h.store.get = async (key, opts) => {
    if (key === 'sound') throw Error()
    return get(key, opts)
  }
  await refreshSettings(h.$, s, ui)
  expect(h.atoms.sound).toBe(false)
  expect(h.writes).toEqual(['sound'])
})

test('only the latest saved sound is previewed, even when muted', async () => {
  const h = client(memory({ sound: false })), s = createSettingsSession()
  const played: string[] = []
  Object.assign(h.$, {
    session: { surfaces: async () => ['terminal'], info: async () => ({ platform: 'macos' }) },
    audio: { play: async ({ asset }: { asset: string }) => { played.push(asset); throw Error() } },
  })
  await refreshSettings(h.$, s, ui)
  const pick = (id: string) => enqueueSetting(h.$, s, { key: 'soundChoice', value: id }, ui,
    { id, file: `assets/${id}.wav` })
  const hold = holdWrite(h), first = pick('a')
  await hold.entered
  const second = pick('b')
  expect(played).toEqual([])
  hold.resume()
  await Promise.all([first, second])
  expect(played).toEqual(['assets/b.wav'])
  h.store.set = async () => { throw Error() }
  await pick('c')
  expect(played).toEqual(['assets/b.wav'])
  expect(h.disk.soundChoice).toBe('b')
  expect(h.atoms.soundChoice).toBe('b')
})

for (const stage of ['route', 'playing']) test(`latest preview survives delayed ${stage}`, async () => {
  const h = client(), s = createSettingsSession(), entered = gate(), resume = gate()
  const played: string[] = []
  let first = true
  async function pause() {
    if (!first) return
    first = false
    entered.release()
    await resume.wait
  }
  Object.assign(h.$, {
    session: { surfaces: async () => ['terminal'], info: async () => {
      if (stage === 'route') await pause()
      return { platform: 'macos' }
    } },
    audio: { play: async ({ asset }: { asset: string }) => {
      played.push(asset)
      if (stage === 'playing') await pause()
      throw Error('private path')
    } },
  })
  const pick = (id: string) => enqueueSetting(h.$, s, { key: 'soundChoice', value: id }, ui,
    { id, file: `assets/${id}.wav` })
  const a = pick('a')
  await Promise.race([a, entered.wait])
  await pick('b')
  expect(h.disk.soundChoice).toBe('b')
  resume.release()
  await a
  expect(played).toEqual(stage === 'route' ? ['assets/b.wav'] : ['assets/a.wav', 'assets/b.wav'])
  expect(h.notices).toEqual(['Could not play sound'])
  Object.assign(h.$, { ui: { toast: () => { throw Error() } } })
  await pick('c')
  expect(h.disk.soundChoice).toBe('c')
})

test('a refreshed choice from another window supersedes a pending preview', async () => {
  const shared = memory(), a = client(shared), b = client(shared), s = createSettingsSession()
  const entered = gate(), resume = gate(), played: string[] = []
  Object.assign(a.$, {
    session: { surfaces: async () => ['terminal'], info: async () => {
      entered.release()
      await resume.wait
      return { platform: 'macos' }
    } },
    audio: { play: async ({ asset }: { asset: string }) => { played.push(asset); throw Error() } },
  })
  const first = enqueueSetting(a.$, s, { key: 'soundChoice', value: 'a' }, ui, { id: 'a', file: 'assets/a.wav' })
  await entered.wait
  await saveSetting(b.$, { key: 'soundChoice', value: 'b' })
  await refreshSettings(a.$, s, ui)
  expect(a.atoms.soundChoice).toBe('b')
  resume.release()
  await first
  expect(played).toEqual([])
  expect(a.notices).toEqual([])
})

test('HUD and settings use conditional writes and reload external changes on open', async ($, on) => {
  const m = memory()
  const events: unknown[] = []
  on('ui.toast', (_, e) => { events.push(e); return { value: undefined } })
  const conditions: (number | undefined)[] = []
  on('command.register', () => ({ value: { command: 'buttons-config' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', () => ({ value: undefined }))
  on('fs.read', (_, e) => ({ value: e.path.endsWith('/buttons.json') ? '{"buttons":[{"id":"a","title":"A"}]}' : '{}' }))
  on('fs.list', () => ({ value: [] }))
  on('config.list', () => ({ value: [] }))
  on('store.get', (_, e) => m.store.get(e.key, { isVersioned: true }))
  on('store.set', async (_, e) => {
    if (e.key !== 'buttonPermissions.v1') conditions.push(e.ifVersion)
    return { value: await m.store.set(e.key, e.value, e.ifVersion === undefined ? undefined : { ifVersion: e.ifVersion }) }
  })
  on('clock.now', () => ({ value: 10000000000 }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  await $.session.start({ cwd: '/app', surface: 'terminal', isInteractive: true })
  const hud = await $.ui.mount({ plugin: 'quick-buttons', component: 'AbovePrompt', surface: 'terminal',
    props: { view: {}, bodyColumns: 100, maxRows: 10, isWorking: false, isCollapsed: false, hasSurvey: false, scroll: { offset: 0, bodyRows: 10 } } })
  await hud.press({ key: 'sound' })
  await m.store.set('disabled', { foreign: true })
  await hud.press({ key: 'settings' })
  const pane = await $.ui.mount({ plugin: 'quick-buttons', component: 'Pane', requestId: 'quick-buttons-settings', surface: 'terminal',
    props: { title: 'Settings', isFocused: true, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} } })
  await pane.press({ key: 'sound-toggle' })
  await pane.press({ key: 'a-toggle' })
  expect(events).toEqual([])
  expect(conditions).toEqual([0, 1, 1])
  expect(m.disk.sound).toBe(true)
  expect(m.disk.disabled).toEqual({ foreign: true, a: true })
  await pane.unmount()
  await hud.unmount()
})

import { changeLanguage } from './register'

test('changing language drains writes, rejects overlapping clicks and uses the returned language', async () => {
  const h = client(), s = createSettingsSession(), hold = holdWrite(h)
  const calls: unknown[] = []
  Object.assign(h.$, { config: { set: async (req: unknown) => { calls.push(req); return { value: 'fr' } } } })
  const saving = enqueueSetting(h.$, s, { key: 'sound' }, ui)
  await hold.entered
  const changing = changeLanguage(h.$, s, 'es', ui)
  await changeLanguage(h.$, s, 'ru', ui)
  expect(calls).toEqual([])
  await enqueueSetting(h.$, s, { key: 'sound' }, ui)
  expect(calls).toEqual([])
  expect(h.notices).toEqual([ui.settingsBusy, ui.settingsBusy])
  hold.resume()
  await saving
  expect(await changing).toBe('fr')
  expect(calls).toEqual([{ key: 'quick-buttons.language', value: 'es' }])
  const next = client(h)
  await refreshSettings(next.$, createSettingsSession(), ui)
  expect(next.atoms.sound).toBe(false)
})

for (const mode of ['deny', 'throw', 'closed']) {
  test(`language ${mode}: no stale retitle and input recovers`, async () => {
    const h = client(), s = createSettingsSession()
    Object.assign(h.$, { config: { set: async () => {
      if (mode === 'deny') return { deny: 'private' }
      if (mode === 'throw') throw Error('private')
      s.paneGeneration++
      return { value: 'ru' }
    } } })
    expect(await changeLanguage(h.$, s, 'ru', ui)).toBeUndefined()
    expect(h.notices).toEqual(mode === 'closed' ? [] : [ui.languageFailed])
    await enqueueSetting(h.$, s, { key: 'sound' }, ui)
    expect(h.disk.sound).toBe(false)
  })
}

test('one session can save while another session is waiting for storage', async () => {
  const a = client(), b = client(), hold = holdWrite(a)
  const first = createSettingsSession(), second = createSettingsSession()
  const saving = enqueueSetting(a.$, first, { key: 'disabled', id: 'a' }, ui)
  await hold.entered
  try {
    expect(second.pending.length).toBe(0)
    await enqueueSetting(b.$, second, { key: 'disabled', id: 'b' }, ui)
    expect(b.writes).toEqual(['disabled'])
    expect(b.atoms.disabled).toEqual({ b: true })
  } finally {
    hold.resume()
    await saving
  }
  expect(a.disk.disabled).toEqual({ a: true })
})
