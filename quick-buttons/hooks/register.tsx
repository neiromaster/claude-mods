import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'
import {
  actionFor, buttonsFor, decodeBytes, parseTrusted, projectRoot, resolveInputs,
  type Action, type CatalogEntry, type CatalogInput, type CatalogSnapshot, type HudButton, type MutableInputs,
} from './catalog'
import { languageOptions, uiStringsFor, type Locales, type UiStrings } from './locales'

const PANE = 'quick-buttons-settings'
const SOUND_MIN_MS = 5000

// ---- Catalog and locale sources ----

async function readCatalog($: EngineInterface, path: string): Promise<CatalogEntry[] | undefined> {
  try { return parseTrusted(await $.fs.read(path)) }
  catch { return undefined }
}

async function homeDir($: EngineInterface): Promise<string | undefined> {
  const win = await $.env.get("USERPROFILE")
  if (win) return win.replace(/\\/g, '/')
  const unix = await $.env.get("HOME")
  return unix ?? undefined
}

async function readInput($: EngineInterface, path: string, bytes: boolean): Promise<CatalogInput> {
  if (!path) return { path, state: 'no-path', raw: '' }
  try {
    const raw = bytes ? (await $.fs.read(path, { as: 'bytes' })).base64 : await $.fs.read(path)
    return { path, state: 'read', raw }
  } catch (error) {
    return { path, state: /\bENOENT\b/.test(String(error)) ? 'absent' : 'error', raw: '' }
  }
}

export async function readMutableInputs($: EngineInterface, cwd?: string): Promise<MutableInputs> {
  const home = await homeDir($)
  const root = projectRoot(cwd)
  return {
    global: await readInput($, home ? `${home}/.claude/quick-buttons.buttons.json` : '', false),
    project: await readInput($, root ? `${root}/quick-buttons.json` : '', true),
  }
}

// Actions and permission checks always read all layers afresh.
export async function readSnapshot($: EngineInterface, cwd?: string): Promise<CatalogSnapshot> {
  const shipped = await readCatalog($, `${$.plugin.root}/buttons.json`)
  return resolveInputs(shipped ?? [], await readMutableInputs($, cwd)).snapshot
}

async function loadLocales($: EngineInterface): Promise<Locales | undefined> {
  try {
    const raw = await $.fs.read(`${$.plugin.root}/locales.json`)
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    const out: Record<string, Partial<UiStrings>> = {}
    for (const [lg, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (lg.startsWith('$') || typeof v !== 'object' || v === null) continue
      const rec: Partial<UiStrings> = {}
      for (const [f, s] of Object.entries(v as Record<string, unknown>)) {
        if (typeof s === 'string') rec[f as keyof UiStrings] = s
      }
      out[lg] = rec
    }
    return out
  } catch {
    return undefined
  }
}

// ---- Display cache ----

interface RenderCache {
  root: string
  cwd?: string
  revision: number
  last?: { shipped: CatalogEntry[]; inputs: MutableInputs; snapshot: CatalogSnapshot }
  locales?: Promise<Locales | undefined>
  shipped?: Promise<CatalogEntry[] | undefined>
}

export function createRenderCache(root: string, cwd?: string): RenderCache { return { root, cwd, revision: 0 } }

export async function renderLocales($: EngineInterface, cache: RenderCache): Promise<Locales> {
  const pending = cache.locales ??= loadLocales($)
  const value = await pending
  if (!value && cache.locales === pending) cache.locales = undefined
  return value ?? {}
}

export async function shippedEntries($: EngineInterface, cache: RenderCache): Promise<CatalogEntry[] | undefined> {
  const pending = cache.shipped ??= readCatalog($, `${cache.root}/buttons.json`)
  const value = await pending
  if (!value && cache.shipped === pending) cache.shipped = undefined
  return value
}

function sameInput(a: CatalogInput, b: CatalogInput) {
  return a.path === b.path && a.state === b.state && a.raw === b.raw
}

// Never share in-flight mutable reads: each HUD render must observe its own
// project bytes, even if a newer render has already filled the single slot.
export async function renderSnapshot($: EngineInterface, cache: RenderCache): Promise<CatalogSnapshot> {
  const revision = ++cache.revision
  const shipped = await shippedEntries($, cache)
  const inputs = await readMutableInputs($, cache.cwd)
  const last = cache.last
  if (last && last.shipped === shipped && sameInput(last.inputs.global, inputs.global) &&
      sameInput(last.inputs.project, inputs.project)) return last.snapshot
  const { snapshot, reusable } = resolveInputs(shipped ?? [], inputs)
  if (revision === cache.revision) cache.last = shipped && reusable ? { shipped, inputs, snapshot } : undefined
  return snapshot
}

// ---- Per-button approvals. No prompt or project path is persisted. ----
const PERMISSIONS = 'buttonPermissions.v1'
const DAY = 86400000
const LIMIT = 256 * 1024
export type GrantKey = { pathDigest: string; fileDigest: string; id: string; actionDigest: string }
type Grant = Pick<GrantKey, 'id' | 'actionDigest'> & { lastUsedAt: number; owner?: string }
type Prior = Pick<Grant, 'actionDigest' | 'owner' | 'lastUsedAt'> | null
type Project = Pick<GrantKey, 'pathDigest' | 'fileDigest'> & { grants: Grant[] }
type Book = { version: 1; generation: number; lastSweepAt: number; projects: Project[] }
type Operation =
  | { kind: 'use'; key: GrantKey }
  | { kind: 'save'; key: GrantKey; generation: number; owner: string; prior: Prior }
  | { kind: 'rollback'; key: GrantKey; owner: string }
  | { kind: 'reset'; pathDigest?: string }
  | { kind: 'observe'; pathDigest: string; fileDigest?: string; changed: boolean }
  | { kind: 'sweep' } | { kind: 'inspect' }
type Outcome = { kind: 'hit' | 'miss' | 'saved' | 'revoked' | 'stale' | 'unavailable' | 'unknown'; generation: number; prior?: Prior }

async function sha(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

function actionHash(action: Extract<Action, { kind: 'text' }>) {
  return sha(JSON.stringify([1, action.kind, action.label, action.text]))
}

export async function fingerprint(snapshot: CatalogSnapshot, action: Action): Promise<GrantKey | undefined> {
  // 2.1.358 has no verified project command identity. Never mint a command grant.
  if (!action.project || action.kind !== 'text' || !snapshot.path || snapshot.status !== 'present') return
  try {
    return {
      id: action.id,
      pathDigest: await sha(snapshot.path),
      fileDigest: await sha(decodeBytes(snapshot.bytes)),
      actionDigest: await actionHash(action),
    }
  } catch { return undefined }
}

function emptyBook(): Book {
  return { version: 1, generation: 0, lastSweepAt: 0, projects: [] }
}

function validOwner(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value)
}

function parseBook(value: unknown): Book {
  if (value === undefined) return emptyBook()
  const book = JSON.parse(JSON.stringify(value)) as Book
  const digest = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
  const stamp = (v: number) => Number.isSafeInteger(v) && v >= 0
  if (book?.version !== 1 || !stamp(book.generation) || !stamp(book.lastSweepAt) ||
      !Array.isArray(book.projects) || book.projects.length > 100) throw Error('Invalid approvals')
  const paths = new Set<string>()
  for (const p of book.projects) {
    if (!digest(p.pathDigest) || !digest(p.fileDigest) || paths.has(p.pathDigest) ||
        !Array.isArray(p.grants)) throw Error('Invalid project')
    paths.add(p.pathDigest)
    const ids = new Set<string>()
    for (const g of p.grants) {
      if (typeof g.id !== 'string' || !g.id || ids.has(g.id) || !digest(g.actionDigest) ||
          !stamp(g.lastUsedAt) || (g.owner !== undefined && !validOwner(g.owner))) throw Error('Invalid approval')
      ids.add(g.id)
    }
  }
  return book
}

function active(g: Grant, now: number): boolean {
  return g.lastUsedAt <= now && now - g.lastUsedAt < 90 * DAY
}

function lookup(book: Book, key: GrantKey, now: number): Grant | undefined {
  const p = book.projects.find(p => p.pathDigest === key.pathDigest && p.fileDigest === key.fileDigest)
  return p?.grants.find(g => g.id === key.id && g.actionDigest === key.actionDigest && active(g, now))
}

export async function countCurrent($: EngineInterface, keys: GrantKey[], now: number): Promise<number> {
  const { value } = await $.store.get(PERMISSIONS, { isVersioned: true })
  const book = parseBook(value)
  return keys.filter(k => lookup(book, k, now)).length
}

function prune(book: Book, now: number) {
  for (const p of book.projects) p.grants = p.grants.filter(g => active(g, now))
  book.projects = book.projects.filter(p => p.grants.length)
}

function bound(book: Book) {
  const latest = (p: Project) => Math.max(...p.grants.map(g => g.lastUsedAt))
  if (book.projects.length > 100) {
    book.projects.sort((a, b) => latest(a) - latest(b))
    book.projects.shift()
  }
  const size = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length
  let excess = size(book) - LIMIT
  if (excess <= 0) return
  const oldest = book.projects.flatMap(p => p.grants).sort((a, b) => a.lastUsedAt - b.lastUsedAt)
  const remove = new Set<Grant>()
  for (const g of oldest) {
    if (excess <= 0) break
    remove.add(g)
    excess -= size(g)
  }
  for (const p of book.projects) p.grants = p.grants.filter(g => !remove.has(g))
  book.projects = book.projects.filter(p => p.grants.length)
}

function priorGrant(book: Book, key: GrantKey): Prior {
  const project = book.projects.find(p => p.pathDigest === key.pathDigest && p.fileDigest === key.fileDigest)
  const grant = project?.grants.find(g => g.id === key.id)
  if (!grant) return null
  const { actionDigest, lastUsedAt, owner } = grant
  return { actionDigest, lastUsedAt, owner }
}

function unchanged(a: Prior, b: Prior): boolean {
  return a === b || (!!a && !!b && a.actionDigest === b.actionDigest &&
    a.lastUsedAt === b.lastUsedAt && a.owner === b.owner)
}

function change(book: Book, op: Operation, now: number): Outcome['kind'] {
  if (op.kind === 'rollback') {
    // Never apply file-transition or eviction rules to a compensating write.
    const { pathDigest, fileDigest, id, actionDigest } = op.key
    const project = book.projects.find(p => p.pathDigest === pathDigest && p.fileDigest === fileDigest)
    if (!project || !validOwner(op.owner)) return 'miss'
    const index = project.grants.findIndex(g => g.id === id && g.actionDigest === actionDigest && g.owner === op.owner)
    if (index < 0) return 'miss'
    project.grants.splice(index, 1)
    if (!project.grants.length) book.projects = book.projects.filter(p => p !== project)
    return 'revoked'
  }
  if (op.kind === 'reset') {
    book.projects = book.projects.filter(p => op.pathDigest !== undefined && p.pathDigest !== op.pathDigest)
    book.generation++
    return 'revoked'
  }
  if (op.kind === 'inspect') return 'miss'
  if (op.kind === 'sweep') {
    if (book.lastSweepAt && now >= book.lastSweepAt && now - book.lastSweepAt < DAY) return 'miss'
    prune(book, now)
    book.lastSweepAt = now
    return 'saved'
  }
  const key = op.kind === 'observe' ? op : op.key
  let project = book.projects.find(p => p.pathDigest === key.pathDigest)
  if (project && project.fileDigest !== key.fileDigest) {
    if (op.kind === 'save') return 'stale'
    book.projects = book.projects.filter(p => p !== project)
    book.generation++
    return 'revoked'
  }
  if (op.kind === 'observe') {
    // Fence a concurrent first save even when there is no entry to remove.
    if (!project && op.changed) {
      book.generation++
      return 'revoked'
    }
    return 'miss'
  }
  if (op.kind === 'use') {
    const grant = lookup(book, op.key, now)
    if (!grant) return 'miss'
    grant.lastUsedAt = now
    return 'hit'
  }
  if (op.generation !== book.generation || !unchanged(priorGrant(book, op.key), op.prior)) return 'stale'
  const { pathDigest, fileDigest, actionDigest, id } = op.key
  if (!project) {
    project = { pathDigest, fileDigest, grants: [] }
    book.projects.push(project)
  }
  project.grants = project.grants.filter(g => g.id !== id)
  project.grants.push({ id, actionDigest, lastUsedAt: now, owner: op.owner })
  prune(book, now)
  return 'saved'
}

export async function updatePermissions($: EngineInterface, op: Operation, now?: number,
  current?: () => boolean): Promise<Outcome> {
  const stale: Outcome = { kind: 'stale', generation: -1 }
  let conflict = false
  const unavailable: Outcome = { kind: 'unavailable', generation: -1 }
  try {
    now ??= op.kind === 'rollback' ? 0 : await $.clock.now()
    for (let attempt = 0; attempt < 3; attempt++) {
      const { value, version } = await $.store.get(PERMISSIONS, { isVersioned: true })
      let book: Book
      try { book = parseBook(value) } catch {
        if (conflict && op.kind === 'save') return stale
        if (op.kind !== 'reset' || op.pathDigest !== undefined) return unavailable
        book = emptyBook()
        book.generation = now
      }
      const kind = change(book, op, now)
      const outcome: Outcome = { kind, generation: book.generation }
      if (op.kind === 'use' && kind === 'miss') outcome.prior = priorGrant(book, op.key)
      if (kind === 'miss' || kind === 'stale') return outcome
      if (op.kind !== 'rollback') bound(book)
      if ((op.kind === 'save' || (op.kind === 'use' && kind === 'hit')) && !lookup(book, op.key, now)) return unavailable
      if (op.kind === 'save' && current && !current()) return stale
      let result
      try {
        result = await $.store.set(PERMISSIONS, book, { ifVersion: version })
      } catch {
        if (op.kind !== 'save') return unavailable
        // The write may have committed even if the acknowledgement was lost.
        // Never replay it. Only the original, unchanged slot permits a one-off.
        try {
          const latest = parseBook((await $.store.get(PERMISSIONS, { isVersioned: true })).value)
          const project = latest.projects.find(p => p.pathDigest === op.key.pathDigest)
          if (project && project.fileDigest !== op.key.fileDigest) return stale
          const slot = priorGrant(latest, op.key)
          if (slot?.owner === op.owner && slot.actionDigest === op.key.actionDigest) {
            return { kind: 'saved', generation: latest.generation }
          }
          if (conflict || latest.generation !== op.generation || !unchanged(slot, op.prior)) return stale
          return unavailable
        } catch { return { kind: 'unknown', generation: -1 } }
      }
      if (result.isSet) return op.kind === 'use' && kind === 'revoked'
        ? { kind: 'miss', generation: book.generation } : outcome
      conflict = true
    }
  } catch {
    if (!conflict) return unavailable
  }
  // After a CAS miss a reset may have won. Do not send as a one-off.
  return op.kind === 'save' ? stale : unavailable
}

// ---- Session settings ----

// Renders reading the atom are subscribed and redraw on writes by themselves.
const disabledAtom = atom({ plugin: 'quick-buttons', key: 'disabled' } as const, {})
const soundAtom = atom({ plugin: 'quick-buttons', key: 'sound' } as const, true)

type Settings = { disabled: Record<string, boolean>; sound: boolean; soundChoice: string }
type Intent = { key: 'disabled'; id: string; value: boolean }
  | { key: 'sound'; value: boolean } | { key: 'soundChoice'; value: string }
type SaveResult = { status: 'saved' | 'failed' | 'unknown'; snapshot?: Partial<Settings> }

function isMap(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// The display only understands booleans. Writes merge into the raw map instead,
// including IDs that aren't in this project's catalog.
function decodeSetting(key: keyof Settings, value: unknown): Partial<Settings> {
  if (key === 'sound') return { sound: typeof value === 'boolean' ? value : true }
  if (key === 'soundChoice') return { soundChoice: typeof value === 'string' && value ? value : DEFAULT_SOUND_ID }
  const entries = Object.entries(isMap(value) ? value : {})
  return { disabled: Object.fromEntries(entries.filter((pair): pair is [string, boolean] => typeof pair[1] === 'boolean')) }
}

export async function saveSetting($: EngineInterface, intent: Intent): Promise<SaveResult> {
  const { key } = intent
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { value, version } = await $.store.get(key, { isVersioned: true })
      if (key === 'disabled' && value !== undefined && !isMap(value)) return { status: 'failed' }
      const next = intent.key === 'disabled'
        ? { ...(isMap(value) ? value : {}), [intent.id]: intent.value }
        : intent.value
      const result = await $.store.set(key, next, { ifVersion: version })
      if (result.isSet) return { status: 'saved', snapshot: decodeSetting(key, next) }
    } catch { break }
  }
  // A rejected write may already have reached disk. Verify, don't replay it.
  try {
    const { value } = await $.store.get(key, { isVersioned: true })
    const matches = intent.key === 'disabled'
      ? isMap(value) && Object.hasOwn(value, intent.id) && value[intent.id] === intent.value
      : value === intent.value
    return { status: matches ? 'saved' : 'failed', snapshot: decodeSetting(key, value) }
  } catch { return { status: 'unknown' } }
}

type SettingAction = { key: 'disabled'; id: string } | { key: 'sound' } | { key: 'soundChoice'; value: string }
interface SettingsSession {
  revisions: Record<keyof Settings, number>
  accepted: Record<keyof Settings, number>
  confirmed: Settings
  view: Settings
  pending: Intent[]
  writes: Promise<void>
  rendered: Promise<void>
  latestChoice?: Intent
  paneGeneration: number
  changingLanguage: boolean
}

export function createSettingsSession(): SettingsSession {
  const initial = { disabled: {}, sound: true, soundChoice: DEFAULT_SOUND_ID }
  const zeros = { disabled: 0, sound: 0, soundChoice: 0 }
  return { revisions: { ...zeros }, accepted: { ...zeros }, confirmed: initial, view: initial, pending: [], writes: Promise.resolve(),
    rendered: Promise.resolve(), paneGeneration: 0, changingLanguage: false }
}

function notify($: EngineInterface, message: string) {
  try { $.ui.toast(message) } catch { /* Notification failure must not stop persistence. */ }
}

// Project outstanding targets over the latest confirmed snapshot. Disk and
// rendering have distinct queues: a slow write must not stall the next click.
function publishSettings($: EngineInterface, s: SettingsSession, key: keyof Settings, ui: UiStrings) {
  const view = { ...s.confirmed, disabled: { ...s.confirmed.disabled } }
  for (const change of s.pending) {
    if (change.key === 'disabled') Object.defineProperty(view.disabled, change.id,
      { value: change.value, enumerable: true, configurable: true })
    else if (change.key === 'sound') view.sound = change.value
    else view.soundChoice = change.value
  }
  s.view = view
  s.rendered = s.rendered.then(async () => {
    if (key === 'disabled') await $.state.set({ plugin: 'quick-buttons', key: 'disabled' }, s.view.disabled)
    else if (key === 'sound') await $.state.set({ plugin: 'quick-buttons', key: 'sound' }, s.view.sound)
    else await $.state.set({ plugin: 'quick-buttons', key: 'soundChoice' }, s.view.soundChoice)
  }).catch(() => notify($, ui.displayFailed))
  return s.rendered
}

export async function enqueueSetting($: EngineInterface, s: SettingsSession, action: SettingAction, ui: UiStrings, previewChoice?: SoundChoice) {
  if (s.changingLanguage) return notify($, ui.settingsBusy)
  const intent: Intent = action.key === 'disabled'
    ? { ...action, value: s.view.disabled[action.id] !== true }
    : action.key === 'sound' ? { ...action, value: !s.view.sound } : { ...action }
  if (intent.key === 'soundChoice') s.latestChoice = intent
  s.pending.push(intent)
  publishSettings($, s, intent.key, ui)
  let canPreview = false
  s.writes = s.writes.then(async () => {
    const key = intent.key
    const started = s.revisions[key]
    const result = await saveSetting($, intent)
    const verified = await reconcileSetting($, s, key, started, result)
    canPreview = result.status === 'saved' && verified
    s.pending.shift()
    if (result.status !== 'saved') notify($, result.status === 'failed' ? ui.saveFailed : ui.saveUnknown)
    else if (!verified) notify($, ui.displayFailed)
    await publishSettings($, s, intent.key, ui)
  })
  await s.writes
  if (canPreview && previewChoice && s.latestChoice === intent) {
    const current = () => s.latestChoice === intent && s.confirmed.soundChoice === previewChoice.id
    const result = await playSound($, previewChoice, current)
    if (result === 'failed' && current()) notify($, ui.previewFailed)
  }
}

// These are local request numbers, not ordered store versions. A concurrent
// reload may already have seen another window's change after our commit.
async function reconcileSetting($: EngineInterface, s: SettingsSession, key: keyof Settings, started: number, result: SaveResult): Promise<boolean> {
  if (started === s.revisions[key]) {
    s.revisions[key]++ // Fence loads started before this save.
    s.confirmed = { ...s.confirmed, ...result.snapshot }
    return true
  }
  const control = s.revisions[key] + 1
  const outcome = await refreshKey($, s, key)
  if (outcome === 'accepted' || s.accepted[key] > control) return true

  // Don't wait for or invalidate a newer load. Prefer any observation made
  // during the save over its delayed acknowledgement until the next reload.
  if (s.accepted[key] <= started) s.confirmed = { ...s.confirmed, ...result.snapshot }
  return false
}

async function refreshKey($: EngineInterface, s: SettingsSession, key: keyof Settings): Promise<'accepted' | 'failed' | 'superseded'> {
  const revision = ++s.revisions[key]
  let snapshot: Partial<Settings>
  try {
    snapshot = decodeSetting(key, await $.store.get(key))
  } catch { return revision === s.revisions[key] ? 'failed' : 'superseded' }
  if (revision !== s.revisions[key]) return 'superseded'
  s.accepted[key] = revision
  s.confirmed = { ...s.confirmed, ...snapshot }
  return 'accepted'
}

export async function refreshSettings($: EngineInterface, s: SettingsSession, ui: UiStrings) {
  const keys = ['disabled', 'sound', 'soundChoice'] as const
  await Promise.all(keys.map(async key => {
    if (await refreshKey($, s, key) !== 'superseded') await publishSettings($, s, key, ui)
  }))
}

// A language write can reload the mod. Finish accepted saves before calling
// the config writer and don't retitle a pane that was closed in the meantime.
export async function changeLanguage($: EngineInterface, s: SettingsSession, value: string, ui: UiStrings) {
  if (s.changingLanguage) { notify($, ui.settingsBusy); return }
  s.changingLanguage = true
  const generation = s.paneGeneration
  try {
    await s.writes
    const result = await $.config.set({ key: 'quick-buttons.language', value })
    if (result.deny !== undefined || typeof result.value !== 'string') {
      notify($, ui.languageFailed)
      return
    }
    if (generation === s.paneGeneration) return result.value
  } catch { notify($, ui.languageFailed) }
  finally { s.changingLanguage = false }
}

// ---- Completion sounds (auto-discovered in assets/) ----

// Every audio file dropped into assets/ becomes a picker entry; the base
// name is the choice id (attention.wav -> 'attention'). locales.json may override
// the picker label per language with a sound<Name> key (attention -> soundAttention).
const SOUND_EXTENSIONS = new Set(['.wav', '.mp3', '.ogg', '.flac', '.aiff'])
const DEFAULT_SOUND_ID = 'attention'

interface SoundChoice {
  id: string
  file: string
}

function capitalize(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1)
}

export function soundLabel(id: string, ui: UiStrings): string {
  const custom = ui[`sound${capitalize(id)}`]
  return typeof custom === 'string' && custom !== '' ? custom : capitalize(id)
}

export async function listSoundChoices($: EngineInterface): Promise<SoundChoice[]> {
  try {
    const entries = await $.fs.list(`${$.plugin.root}/assets`)
    const names: string[] = (Array.isArray(entries) ? entries : [])
      .map(e =>
        typeof e === 'string'
          ? e
          : typeof (e as { name?: unknown })?.name === 'string'
            ? (e as { name: string }).name
            : '',
      )
      .map(name => name.replace(/\/+$/, '').split('/').pop() ?? '')
      .filter(name => {
        const dot = name.lastIndexOf('.')
        // Asset filenames are untrusted input that reaches spawned OS
        // players, so anything outside a conservative allowlist is skipped
        // rather than played.
        return dot > 0 && /^[\w .-]+$/.test(name.slice(0, dot)) && SOUND_EXTENSIONS.has(name.slice(dot).toLowerCase())
      })
    // The shipped default first, then the rest alphabetically.
    return names
      .map(name => {
        const dot = name.lastIndexOf('.')
        return { id: name.slice(0, dot).toLowerCase(), file: `assets/${name}` }
      })
      .sort((a, b) =>
        a.id === DEFAULT_SOUND_ID ? -1 : b.id === DEFAULT_SOUND_ID ? 1 : a.id.localeCompare(b.id),
      )
  } catch {
    return [{ id: DEFAULT_SOUND_ID, file: `assets/${DEFAULT_SOUND_ID}.wav` }]
  }
}

const soundChoiceAtom = atom(
  { plugin: 'quick-buttons', key: 'soundChoice' } as const,
  DEFAULT_SOUND_ID,
)

export function chooseSound(choices: SoundChoice[], want: string): SoundChoice | undefined {
  return choices.find(c => c.id === want) ?? choices.find(c => c.id === DEFAULT_SOUND_ID) ?? choices[0]
}

type Route = 'skip' | 'engine' | 'linux' | 'windows' | 'wsl'
type Playback = 'done' | 'skipped' | 'failed'
type Current = () => boolean
// Sample live state asynchronously, then validate the snapshot at handoff.
type CanStart = () => Promise<Current>

export async function audioRoute($: EngineInterface): Promise<Route> {
  try {
    const surfaces = await $.session.surfaces()
    if (!surfaces.length) return 'skip'
    if (surfaces.some(s => s !== 'terminal')) return 'engine'
    const { platform, isHosted, isWorkspaceRemote } = await $.session.info()
    if (!isHosted && !isWorkspaceRemote && (platform === 'linux' || platform === 'windows' || platform === 'wsl')) {
      const attached = await $.session.surfaces()
      if (!attached.length) return 'skip'
      return attached.every(s => s === 'terminal') ? platform : 'engine'
    }
  } catch { /* Don't start a local process without a known terminal platform. */ }
  return 'engine'
}

export async function playEngine($: EngineInterface, choice: SoundChoice, current: Current, canStart?: CanStart): Promise<Playback> {
  if (!current()) return 'skipped'
  const ready = canStart && await canStart()
  if (!current() || (ready && !ready())) return 'skipped'
  try {
    await $.audio.play({ asset: choice.file })
    return 'done' // The engine may also have skipped the clip. Never retry it.
  } catch { return 'failed' }
}

const AUDIO_LIMIT_MS = 8000
type RunContext = { deadline: number; current: Current; canStart?: CanStart; onUnopened?: () => void }

async function runAudio($: EngineInterface, ctx: RunContext, argv: string[] | ((ms: number) => string[]), isProbe = false) {
  if (!ctx.current()) return undefined
  const ready = !isProbe && ctx.canStart && await ctx.canStart()
  // Preparing the encoded script can consume the last of the budget.
  if (typeof argv === 'function') {
    const remaining = Math.min(AUDIO_LIMIT_MS, ctx.deadline - await $.clock.now())
    if (!ctx.current()) return undefined
    if (!(remaining > 0)) throw Error('Audio deadline reached')
    argv = argv(remaining)
  }
  const timeoutMs = Math.min(AUDIO_LIMIT_MS, ctx.deadline - await $.clock.now())
  if (!ctx.current()) return undefined
  if (!(timeoutMs > 0)) throw Error('Audio deadline reached')
  if (ready && !ready()) return undefined
  return $.process.run(argv, { cwd: $.plugin.root, timeoutMs })
}

export async function playLinux($: EngineInterface, choice: SoundChoice, ctx: RunContext): Promise<Playback> {
  const candidates = /\.mp3$/i.test(choice.file) ? ['mpg123', 'mpg321', 'ffplay', 'mpv', 'paplay', 'pw-play']
    : /\.wav$/i.test(choice.file) ? ['paplay', 'aplay', 'pw-play', 'ffplay', 'mpv']
    : ['ffplay', 'mpv', 'pw-play', 'paplay']
  // Probe only. Neither the asset path nor the probe's output becomes shell code.
  const probe = await runAudio($, ctx, ['sh', '-c',
    'for p do if command -v "$p" >/dev/null 2>&1; then printf "%s\\n" "$p"; fi; done', 'sh', ...candidates], true)
  if (!probe) return 'skipped'
  if (probe.exitCode !== 0 || probe.isStdoutTruncated) return 'failed'
  const available = new Set(probe.stdout.split('\n'))
  const player = candidates.find(name => available.has(name))
  if (!player) return 'failed'
  const args = player === 'ffplay' ? ['-nodisp', '-autoexit', '-loglevel', 'quiet']
    : player === 'mpv' ? ['--no-video', '--no-terminal', '--no-config'] : []
  const result = await runAudio($, ctx, [player, ...args, `${$.plugin.root}/${choice.file}`])
  return !result ? 'skipped' : result.exitCode === 0 ? 'done' : 'failed'
}

function toPsBase64(script: string): string {
  const bytes = new Uint8Array(script.length * 2)
  for (let i = 0; i < script.length; i++) {
    const code = script.charCodeAt(i)
    bytes[i * 2] = code & 0xff
    bytes[i * 2 + 1] = code >> 8
  }
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin)
}

// UTF-8 bytes -> base64 (btoa alone mishandles non-latin1 characters).
function toBase64(text: string): string {
  let bin = ''
  for (const byte of new TextEncoder().encode(text)) bin += String.fromCharCode(byte)
  return btoa(bin)
}

// Run the WPF dispatcher on the STA thread. Only a failure reported before
// calling Play is safe to distinguish from an interrupted or partial clip.
export async function playMedia($: EngineInterface, path: string, wsl: boolean, ctx: RunContext): Promise<Playback | 'unopened'> {
  const script = (ms: number) => `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationCore
$path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${toBase64(path)}'))
$m = New-Object System.Windows.Media.MediaPlayer
$frame = New-Object System.Windows.Threading.DispatcherFrame
$timer = New-Object System.Windows.Threading.DispatcherTimer
$state = @{ attempted = $false; code = 1 }
$opened = [EventHandler]{
  if ($frame.Continue -and !$state.attempted) {
    $state.attempted = $true
    try { $m.Play() } catch { $frame.Continue = $false }
  }
}
$ended = [EventHandler]{
  if ($state.attempted) { $state.code = 0 }
  $frame.Continue = $false
}
$failed = [System.EventHandler[System.Windows.Media.ExceptionEventArgs]]{
  if (!$state.attempted) { $state.code = 21 }
  $frame.Continue = $false
}
try {
  $m.add_MediaOpened($opened)
  $m.add_MediaEnded($ended)
  $m.add_MediaFailed($failed)
  $timer.Interval = [TimeSpan]::FromMilliseconds(${Math.max(1, ms - 250)})
  $timer.add_Tick({ $frame.Continue = $false })
  $timer.Start()
  $m.Open([Uri]::new($path, [UriKind]::Absolute))
  [System.Windows.Threading.Dispatcher]::PushFrame($frame)
} finally {
  $timer.Stop()
  $m.remove_MediaOpened($opened)
  $m.remove_MediaEnded($ended)
  $m.remove_MediaFailed($failed)
  $m.Close()
}
if ($state.code -eq 21) { [Console]::WriteLine('QB_OPEN_FAILED') }
exit $state.code`
  const result = await runAudio($, ctx, ms => [wsl ? 'powershell.exe' : 'powershell',
    '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', toPsBase64(script(ms))])
  if (!result) return 'skipped'
  if (result.exitCode === 21 && !result.isStdoutTruncated && /^QB_OPEN_FAILED(?:\r?\n)?$/.test(result.stdout)) return 'unopened'
  return result.exitCode === 0 ? 'done' : 'failed'
}

async function playWsl($: EngineInterface, choice: SoundChoice, ctx: RunContext): Promise<Playback> {
  const converted = await runAudio($, ctx, ['wslpath', '-w', `${$.plugin.root}/${choice.file}`], true)
  if (!converted) return 'skipped'
  const path = converted.stdout.replace(/\r?\n$/, '')
  const absolute = /^(?:[a-z]:\\|\\\\[^\\/]+\\[^\\/]+\\).+/i.test(path)
  if (converted.exitCode === 0 && !converted.isStdoutTruncated && absolute && !/[\x00-\x1f\x7f]/.test(path)) {
    const result = await playMedia($, path, true, ctx)
    if (result !== 'unopened') return result
    // This result proves Play was never called; a deferred fallback is safe to retry.
    ctx.onUnopened?.()
  }
  // SystemSound.Play is asynchronous. Keep the interop process alive briefly.
  const fallback = await runAudio($, ctx, ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; [System.Media.SystemSounds]::Asterisk.Play(); Start-Sleep -Milliseconds 700"])
  return !fallback ? 'skipped' : fallback.exitCode === 0 ? 'done' : 'failed'
}

export async function playSound($: EngineInterface, choice: SoundChoice, current: Current, canStart?: CanStart, onUnopened?: () => void): Promise<Playback> {
  try {
    const route = await audioRoute($)
    if (route === 'skip' || !current()) return 'skipped'
    if (route === 'engine') return await playEngine($, choice, current, canStart)
    const ctx = { deadline: await $.clock.now() + AUDIO_LIMIT_MS, current, canStart, onUnopened }
    if (route === 'linux') return await playLinux($, choice, ctx)
    if (route === 'wsl') return await playWsl($, choice, ctx)
    const path = `${$.plugin.root}/${choice.file}`.replace(/\//g, '\\')
    const result = await playMedia($, path, false, ctx)
    return result === 'unopened' ? 'failed' : result
  } catch { return current() ? 'failed' : 'skipped' }
}

// ---- Project command checks ----

type CommandDecision = { kind: 'blocked'; bytes?: never } |
  { kind: 'once'; name: string; args: string; path: string; bytes: string }

// The registry groups personal and project commands under 'user'. Even an
// exact match plus a project file cannot authorize unattended dispatch.
export async function checkCommand($: EngineInterface, cwd: string | undefined, raw: string): Promise<CommandDecision> {
  const blocked = { kind: 'blocked' } as const
  const root = projectRoot(cwd)
  const match = /^([\w.-]+)(?: ([^\r\n\0]*))?$/.exec(raw)
  if (!cwd || !root || !match || match[0] !== raw) return blocked
  const name = match[1]!
  if (name === '.' || name === '..') return blocked
  try {
    const commands = (await $.command.list()).filter(c => c.name === name)
    if (commands.length !== 1 || commands[0]!.source !== 'user') return blocked
    const dir = await $.fs.stat(cwd, { resolve: true })
    if (dir.kind !== 'dir' || !dir.realPath) return blocked
    const resolved = projectRoot(dir.realPath)
    if (!resolved) return blocked
    let path: string | undefined
    for (const suffix of [`/commands/${name}.md`, `/skills/${name}/SKILL.md`]) {
      try {
        const info = await $.fs.stat(root + suffix, { resolve: true })
        if (path || info.kind !== 'file' || info.isLink !== false ||
            info.realPath?.replace(/\\/g, '/') !== resolved + suffix) return blocked
        path = root + suffix
      } catch (error) {
        if (!/^(?:Error: )?ENOENT\b/.test(String(error))) return blocked
      }
    }
    if (!path) return blocked
    const { base64 } = await $.fs.read(path, { as: 'bytes' })
    if (typeof base64 !== 'string') return blocked
    return { kind: 'once', name, args: match[2] ?? '', path, bytes: base64 }
  } catch {
    return blocked
  }
}

// ---- Approval lifecycle. A pending request never leaves this registration. ----
const APPROVAL = 'quick-buttons-approval'
type Pending = {
  token: number; snapshot: CatalogSnapshot; action: Action; lang: string; ui: UiStrings
  decision?: CommandDecision; generation: number; key?: GrantKey; prior: Prior
}
type PermissionSession = {
  countRevision: number; counted?: { snapshot: CatalogSnapshot; lang: string; signature: string }
  settled?: Promise<void>; finishObservation?: () => void
  count: number; observed?: Pick<CatalogSnapshot, 'path' | 'bytes' | 'status'>
  active?: Pending
  observing: number; serial: number; busy: boolean; pending?: Pending; suspended: boolean; confirmReset: boolean
}
export function permissionSession(): PermissionSession {
  return { countRevision: 0, count: 0, observing: 0, serial: 0, busy: false, suspended: false, confirmReset: false }
}
export function cancel(state: PermissionSession, token?: number) {
  if (token !== undefined && state.pending?.token !== token && state.active?.token !== token) return false
  state.serial++
  state.active = undefined
  state.pending = undefined
  state.confirmReset = false
  return true
}

export function preview(value: string): string {
  return JSON.stringify(value).replace(/[\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g,
    ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'))
}

async function current($: EngineInterface, state: PermissionSession, ui: UiStrings, snapshot: CatalogSnapshot, action: Action, lang: string, cwd?: string) {
  const rows = await $.config.list()
  const language = rows.find(row => row.key === 'quick-buttons.language')?.value
  if (typeof language === 'string' && language !== lang) return false
  const fresh = await readSnapshot($, cwd)
  await observe($, state, fresh, ui)
  const candidate = actionFor(fresh, action.id, lang)
  return fresh.path === snapshot.path && fresh.status === snapshot.status && fresh.bytes === snapshot.bytes &&
    JSON.stringify(candidate) === JSON.stringify(action)
}

async function dispatch($: EngineInterface, action: Action, decision?: CommandDecision) {
  if (action.kind === 'text') await $.prompt.submit({ text: action.text, asUser: true })
  else if (!action.project) await $.command.run({ command: action.raw })
  else if (decision?.kind === 'once') await $.command.run({ command: decision.name, args: decision.args })
}

export async function press($: EngineInterface, state: PermissionSession, snapshot: CatalogSnapshot,
  id: string, lang: string, cwd: string | undefined, ui: UiStrings) {
  if (state.busy || state.observing || state.pending) return
  const action = actionFor(snapshot, id, lang)
  if (!action) return
  state.busy = true
  const token = ++state.serial
  try {
    if (!await current($, state, ui, snapshot, action, lang, cwd)) {
      $.ui.toast(ui.changed)
      return
    }
    if (token !== state.serial) return
    if (!action.project) return await dispatch($, action)
    if (snapshot.status !== 'present' || !snapshot.path) return
    const decision = action.kind === 'command' ? await checkCommand($, cwd, action.raw) : undefined
    if (decision?.kind === 'blocked') {
      $.ui.toast(ui.blocked)
      return
    }
    const key = state.suspended ? undefined : await fingerprint(snapshot, action)
    const result = await updatePermissions($, key ? { kind: 'use', key } : { kind: 'inspect' })
    if (token !== state.serial) return
    if (result.kind === 'hit' && !state.suspended) return await dispatch($, action)
    state.pending = { token, snapshot, action, lang, ui, decision, generation: result.generation, prior: result.prior ?? null,
      key: result.kind === 'unavailable' ? undefined : key }
    const opened = await $.ui.open({ id: APPROVAL, title: ui.permissionTitle, focus: true, closeOnEscape: true })
    if (!opened.isPlaced) {
      cancel(state)
      await $.ui.close({ id: APPROVAL })
      $.ui.toast(ui.failed)
    }
  } catch {
    cancel(state)
    $.ui.toast(ui.failed)
  } finally { state.busy = false }
}

function suspendUnknown($: EngineInterface, state: PermissionSession, ui: UiStrings) {
  state.suspended = true
  invalidateCount(state)
  $.ui.toast(ui.permissionUnknown)
}

export async function confirm($: EngineInterface, state: PermissionSession, token: number,
  remember: boolean, cwd?: string) {
  const request = state.pending
  if (state.busy || !request || request.token !== token || (remember && !request.key)) return
  state.pending = undefined
  state.active = request
  state.busy = true
  const { snapshot, action, lang, ui, decision, generation, key } = request
  try {
    const same = await current($, state, ui, snapshot, action, lang, cwd)
    const checked = action.kind === 'command' ? await checkCommand($, cwd, action.raw) : undefined
    const held = await updatePermissions($, { kind: 'inspect' })
    if (token !== state.serial) return
    if (!same || JSON.stringify(checked) !== JSON.stringify(decision) || held.generation !== generation) {
      $.ui.toast(ui.changed)
      return
    }
    if (remember && key) {
      if (state.suspended) return
      let owner: string | undefined
      try { owner = crypto.randomUUID() } catch { /* One-off only without a reliable owner. */ }
      const live = () => token === state.serial && !state.suspended
      if (validOwner(owner)) {
        const result = await updatePermissions($, { kind: 'save', key, generation, owner, prior: request.prior }, undefined, live)
        invalidateCount(state)
        if (!live()) {
          if (result.kind === 'saved' || result.kind === 'unknown') {
            const rollback = await updatePermissions($, { kind: 'rollback', key, owner })
            invalidateCount(state)
            if (rollback.kind === 'unavailable') suspendUnknown($, state, ui)
            // Settings may have opened between commit and acknowledgement.
            try { await update($, permissionRevision, n => n + 1) } catch { notify($, ui.displayFailed) }
          }
          return
        }
        if (result.kind === 'unknown') return suspendUnknown($, state, ui)
        if (result.kind === 'stale' || (result.kind === 'saved' && result.generation !== generation)) {
          $.ui.toast(ui.changed)
          return
        }
        if (result.kind !== 'saved') $.ui.toast(ui.notSaved)
      } else $.ui.toast(ui.notSaved)
    }
    state.active = undefined
    if (state.serial === token) await dispatch($, action, decision)
  } catch {
    $.ui.toast(ui.failed)
  } finally {
    state.active = undefined
    try { await $.ui.close({ id: APPROVAL }) } catch { $.ui.toast(ui.failed) }
    state.busy = false
  }
}

// Only a transition (including the first observation) touches the store.
export async function observe($: EngineInterface, state: PermissionSession, snapshot: CatalogSnapshot, ui: UiStrings) {
  const { path, bytes, status } = snapshot
  if (!path) return
  const last = state.observed
  if (last?.path === path && last.bytes === bytes && last.status === status) return
  state.observed = { path, bytes, status }
  // Invalidate even a confirmation already consumed by its handler. No
  // click can reuse the old approval until all outstanding writes finish.
  if (last) cancel(state)
  invalidateCount(state)
  if (!state.observing++) state.settled = new Promise<void>(resolve => { state.finishObservation = resolve })
  try {
    const pathDigest = await sha(path)
    const fileDigest = status === 'present' ? await sha(decodeBytes(bytes)) : undefined
    const result = await updatePermissions($, { kind: 'observe', pathDigest, fileDigest, changed: !!last })
    if (result.kind !== 'unavailable') return
  } catch { /* No durable invalidation possible. */ }
  finally {
    if (!--state.observing) {
      state.finishObservation?.()
      state.settled = state.finishObservation = undefined
    }
  }
  state.suspended = true
  $.ui.toast(ui.resetFailed)
}

function invalidateCount(state: PermissionSession) {
  state.countRevision++
  state.counted = undefined
  state.count = 0
}

export async function refreshCount($: EngineInterface, state: PermissionSession, snapshot: CatalogSnapshot,
  lang: string, reuse = false) {
  if (reuse && state.counted?.snapshot === snapshot && state.counted.lang === lang) return
  const actions = Array.from(snapshot.project, id => actionFor(snapshot, id, lang))
  // File transitions invalidate separately. Global overrides and language may
  // change the effective action even when the project bytes are unchanged.
  const signature = JSON.stringify([lang, actions])
  if (reuse && signature === state.counted?.signature) {
    state.counted.snapshot = snapshot
    return
  }
  invalidateCount(state)
  const revision = state.countRevision
  if (state.settled) await state.settled
  if (revision !== state.countRevision || state.suspended || snapshot.status !== 'present') return
  try {
    const keys: GrantKey[] = []
    if (actions.length) {
      const pathDigest = await sha(snapshot.path)
      const fileDigest = await sha(decodeBytes(snapshot.bytes))
      for (const action of actions) {
        if (action?.kind === 'text') keys.push({ id: action.id, pathDigest, fileDigest, actionDigest: await actionHash(action) })
      }
    }
    const count = keys.length ? await countCurrent($, keys, await $.clock.now()) : 0
    if (revision !== state.countRevision) return
    state.count = count
    state.counted = { snapshot, lang, signature }
  } catch { /* Leave zero and retry on the next render. */ }
}

export async function resetPermissions($: EngineInterface, state: PermissionSession, cwd: string | undefined,
  all: boolean, ui: UiStrings) {
  if (state.busy) return
  if (all && !state.confirmReset) { state.confirmReset = true; return }
  const root = projectRoot(cwd)
  if (!all && !root) return
  cancel(state)
  state.busy = true
  try {
    const pathDigest = all ? undefined : await sha(`${root}/quick-buttons.json`)
    const result = await updatePermissions($, { kind: 'reset', pathDigest })
    if (result.kind !== 'revoked') throw Error('Reset failed')
    state.suspended = false
    invalidateCount(state)
  } catch {
    state.suspended = true
    invalidateCount(state)
    $.ui.toast(ui.resetFailed)
  } finally { state.busy = false }
}

// ---- UI coordination ----

const permissionRevision = atom({ plugin: 'quick-buttons', key: 'permissionRevision' } as const, 0)

// The settings button is built in, it does not live in buttons.json.
function withSettings(catalog: CatalogEntry[]): CatalogEntry[] {
  const filtered = catalog.filter(b => b.id !== 'settings')
  return [
    ...filtered,
    {
      id: 'settings',
      kind: 'pane' as const,
      title: 'settings',
      titles: { ru: '⚙', en: '⚙' },
    },
  ]
}

async function openSettings($: EngineInterface, ui: UiStrings, settings: SettingsSession, state: PermissionSession, cwd: string | undefined, lang: string): Promise<void> {
  const generation = ++settings.paneGeneration
  cancel(state)
  await refreshSettings($, settings, ui)
  const snapshot = await readSnapshot($, cwd)
  if (generation !== settings.paneGeneration) return
  await observe($, state, snapshot, ui)
  if (generation !== settings.paneGeneration) return
  await refreshCount($, state, snapshot, lang)
  if (generation !== settings.paneGeneration) return
  const opened = await $.ui.open({
    id: PANE,
    title: `quick-buttons · ${ui.settings}`,
    focus: true,
    closeOnEscape: true,
  })
  if (!opened.isPlaced) {
    $.ui.toast(`quick-buttons: failed to open the pane (${String(opened.reason)})`)
  }
}

// ---- Registration ----

async function notifySound($: EngineInterface, current: Current, canStart?: CanStart, onUnopened?: () => void) {
  try {
    if (!current() || !(await read($, soundAtom) ?? true)) return
    const choices = await listSoundChoices($)
    const want = (await read($, soundChoiceAtom)) ?? DEFAULT_SOUND_ID
    const choice = chooseSound(choices, want)
    if (choice && current()) await playSound($, choice, current, canStart, onUnopened)
  } catch { /* Optional audio must not interrupt a turn or dialog. */ }
}

export const register: Register = (on, options) => {
  const permissions = permissionSession()
  const settings = createSettingsSession()
  let projectCwd: string | undefined
  let cache: RenderCache | undefined
  function generation(root: string) {
    if (!cache || cache.root !== root || cache.cwd !== projectCwd) {
      invalidateCount(permissions)
      cache = createRenderCache(root, projectCwd)
    }
    return cache
  }

  const opts = (options ?? {}) as Record<string, unknown>
  const lang = typeof opts.language === 'string' ? opts.language : 'en'

  const show: Record<string, boolean | undefined> = {}
  for (const [k, v] of Object.entries(opts)) {
    if (k.startsWith('show_')) {
      show[k.slice(5)] = typeof v === 'boolean' ? v : undefined
    }
  }

  let pendingCompletion = false
  let soundGeneration = 0
  let requestGeneration = 0
  let backgroundGeneration = 0
  let mainTurn: { id: string; startedAt?: number } | undefined
  let dialogs = new Map<string, boolean>()
  let permissionPrompts = new Set<string>()

  function discardCompletion() {
    requestGeneration++
    pendingCompletion = false
  }

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      soundGeneration++
      if (e.text) discardCompletion()
      const turn: NonNullable<typeof mainTurn> = mainTurn = { id: e.turnId }
      try { turn.startedAt = await $.clock.now() } catch { /* No clock means no dialog sound. */ }
    } else backgroundGeneration++
    return next(e)
  })

  on('turn.complete', (_, e, next) => {
    if (e.agentId === undefined && (!mainTurn || mainTurn.id === e.turnId)) {
      mainTurn = undefined
      if (e.isAborted) discardCompletion()
      else if (e.durationMs >= SOUND_MIN_MS) pendingCompletion = true
    }
    return next(e)
  })

  // Claude Code remains busy while background agents run. Claim the pending
  // sound before awaiting settings so concurrent idle events cannot replay it.
  on('session.state', async ($, e, next) => {
    if (e.status === 'idle' && !mainTurn && pendingCompletion) {
      pendingCompletion = false
      const generation = soundGeneration
      const request = requestGeneration
      const current = () => generation === soundGeneration && request === requestGeneration
      let handedOff = false
      let deferred = false
      await notifySound($, current, async () => {
        const background = backgroundGeneration
        const { state } = await $.session.info()
        return () => {
          deferred = background !== backgroundGeneration || (state !== undefined && state.status !== 'idle')
          if (deferred) return false
          handedOff = true
          return true
        }
      }, () => { handedOff = false })
      // A short automatic continuation can invalidate this attempt without
      // replacing the request that earned the notification.
      if (!handedOff && request === requestGeneration && (deferred || !current())) pendingCompletion = true
    }
    return next(e)
  })

  on('tool.call', { tool: 'AskUserQuestion' }, async (_, e, next) => {
    const sessionDialogs = dialogs
    try { return await next(e) }
    finally { if (e.tool_use_id) sessionDialogs.set(e.tool_use_id, false) }
  })

  on('ui.render', { component: 'AskUserQuestion' }, ($, e, next) => {
    const turn = mainTurn
    const id = e.props?.tool_use_id ?? e.requestId
    if (turn && id && !dialogs.has(id)) {
      dialogs.set(id, true)
      const startedAt = turn.startedAt
      if (startedAt !== undefined) {
        void $.clock.now().then(now => {
          if (now - startedAt >= SOUND_MIN_MS) return notifySound($, () => mainTurn === turn && dialogs.get(id) === true)
        }).catch(() => { /* Keep rendering if the clock is unavailable. */ })
      }
    }
    return next(e)
  })

  // Ask is the actual terminal permission prompt, including forwarded asks.
  // It can block a subagent even when the main turn has already ended.
  on('ui.render', { component: 'Ask' }, ($, e, next) => {
    const id = e.props?.tool_use_id || e.requestId
    const seen = permissionPrompts
    if (id && !seen.has(id)) {
      seen.add(id)
      void notifySound($, () => permissionPrompts === seen)
    }
    return next(e)
  })

  on('session.start', async ($, e, next) => {
    soundGeneration++
    discardCompletion()
    mainTurn = undefined
    dialogs = new Map()
    permissionPrompts = new Set()
    // The project directory anchors the command trust gate: project-layer
    // buttons may only dispatch commands the project itself defines.
    settings.paneGeneration++
    cancel(permissions)
    invalidateCount(permissions)
    projectCwd = typeof e.cwd === 'string' ? e.cwd : undefined
    const initial = cache = createRenderCache($.plugin.root, projectCwd)
    await $.command.register({
      name: 'buttons-config',
      description: 'Open the quick-buttons settings pane',
    })
    await refreshSettings($, settings, uiStringsFor(await renderLocales($, initial), lang))
    await updatePermissions($, { kind: 'sweep' })
    return next(e)
  })

  on('command.run', { command: 'buttons-config' }, async $ => {
    const active = generation($.plugin.root)
    const locales = await renderLocales($, active)
    if (active !== cache) return { text: 'quick-buttons: session changed.' }
    await openSettings($, uiStringsFor(locales, lang), settings, permissions, projectCwd, lang)
    return { text: 'quick-buttons: settings pane opened.' }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const active = generation($.plugin.root)
    const soundOn = (await read($, soundAtom)) ?? true
    const locales = await renderLocales($, active)
    const ui = uiStringsFor(locales, lang)
    const snapshot = await renderSnapshot($, active)
    if (cache !== active) return next(e)
    await observe($, permissions, snapshot, ui)
    const catalog = withSettings(snapshot.entries)
    const disabled = (await read($, disabledAtom)) ?? {}
    const visible = catalog.filter(b => disabled[b.id] !== true)
    const buttons = buttonsFor(visible, lang, show)
    if (cache !== active || buttons.length === 0) {
      return next(e)
    }

    const { Box, Button } = $.ui.resolve(e)

    const send = (b: HudButton) => () => {
      if (cache === active) return press($, permissions, snapshot, b.id, lang, active.cwd, ui)
    }

    // Prompt buttons on the left, the ⚙ settings button pressed to the right edge.
    const left = buttons.filter(b => b.kind !== 'pane')
    const right = buttons.filter(b => b.kind === 'pane')

    return (
      <Box width={e.props.bodyColumns} justifyContent="space-between">
        <Box columnGap={1}>
          {left.map(b => (
            <Button key={`catalog-button:${b.id}`} label={b.label} onPress={send(b)} />
          ))}
        </Box>
        <Box columnGap={1}>
          <Button
            key="sound"
            label={soundOn ? '🔔' : '🔕'}
            onPress={() => enqueueSetting($, settings, { key: 'sound' }, ui)}
          />
          {right.map(b => (
            <Button
              key={b.id}
              label={b.label}
              onPress={() => openSettings($, ui, settings, permissions, projectCwd, lang).catch(() => notify($, ui.displayFailed))}
            />
          ))}
        </Box>
      </Box>
    )
  })

  on('ui.close', async (_, e, next) => {
    if (e.id === PANE) settings.paneGeneration++
    if (e.id === APPROVAL || e.id === PANE) cancel(permissions)
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: APPROVAL }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const request = permissions.pending ?? permissions.active
    if (!request) return <Text>{uiStringsFor(undefined, lang).changed}</Text>
    const { token, action, snapshot, ui, key } = request
    const command = action.kind === 'command'
    return (
      <Box flexDirection="column">
        <Box flexDirection="column" overflowY="scroll">
          <Text bold>{ui.permissionTitle}</Text>
          <Text>{preview(snapshot.path)}</Text>
          <Text>{preview(action.id)}</Text>
          <Text>{preview(action.label)}</Text>
          <Text bold>{command ? ui.commandWarning : ui.sendAsUser}</Text>
          <Text>{preview(command ? '/' + action.raw : action.text)}</Text>
        </Box>
        <Button key="cancel" label={ui.cancel} onPress={async () => {
          if (!cancel(permissions, token)) return
          await $.ui.close({ id: APPROVAL })
        }} />
        {permissions.pending && <Button key="once" label={command ? ui.runOnce : ui.sendOnce}
          onPress={() => confirm($, permissions, token, false, projectCwd)} />}
        {permissions.pending && key && <Button key="remember" label={ui.remember}
          onPress={() => confirm($, permissions, token, true, projectCwd)} />}
      </Box>
    )
  })

  // Settings pane submenu: language picker and catalog button toggles.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    const active = generation($.plugin.root)
    const { Box, Text, Button, Select } = $.ui.resolve(e)
    const rows = await $.config.list()
    const rowFor = (field: string) => rows.find(r => r.key === 'quick-buttons.' + field)
    const rowValue = (field: string): unknown => rowFor(field)?.value

    const rawLang = rowValue('language')
    const paneLang = typeof rawLang === 'string' ? rawLang : 'en'
    const disabled = (await read($, disabledAtom)) ?? {}
    const soundOn = (await read($, soundAtom)) ?? true
    await read($, permissionRevision)
    const settingsSnapshot = await renderSnapshot($, active)
    const catalog = settingsSnapshot.entries
    const locales = await renderLocales($, active)
    const ui = uiStringsFor(locales, paneLang)

    if (cache !== active) return next(e)
    await observe($, permissions, settingsSnapshot, ui)
    if (cache !== active) return next(e)
    await refreshCount($, permissions, settingsSnapshot, paneLang, true)
    // Resolve the chosen sound against the assets that actually exist.
    const soundChoices = await listSoundChoices($)
    const wantSound = (await read($, soundChoiceAtom)) ?? DEFAULT_SOUND_ID
    if (cache !== active) return next(e)
    const chosenSound = chooseSound(soundChoices, wantSound)

    const langOptions = languageOptions(locales)

    const asking = permissions.confirmReset
    const reset = (all: boolean) => async () => {
      if (asking !== permissions.confirmReset) return
      await resetPermissions($, permissions, projectCwd, all, ui)
      await update($, permissionRevision, n => n + 1)
    }
    const toggles = catalog.filter(b => b.kind === 'prompt')

    return (
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor="#4a9eff"
        paddingX={1}
        paddingTop={1}
        paddingBottom={1}
        rowGap={1}
      >
        <Text bold>⚙ quick-buttons · {ui.settings}</Text>

        <Box flexDirection="column">
          <Text dimColor bold>🌐 {ui.language.toUpperCase()}</Text>
          <Select
            key="lang"
            label={ui.language}
            value={paneLang}
            options={langOptions}
            onSelect={async value => {
              const generation = settings.paneGeneration
              const actual = await changeLanguage($, settings, value, ui)
              if (actual === undefined || generation !== settings.paneGeneration) return
              await openSettings($, uiStringsFor(locales, actual), settings, permissions, projectCwd, actual)
                .catch(() => notify($, ui.displayFailed))
            }}
          />
        </Box>

        <Box flexDirection="column">
          <Text dimColor bold>🔘 {ui.buttons.toUpperCase()}</Text>
          {toggles.map(b => {
            const isOn = disabled[b.id] !== true
            const name = b.titles[paneLang] ?? (b.title || b.id)
            return (
              <Box key={`catalog-row:${b.id}`} paddingLeft={1}>
                <Button
                  key={`catalog-toggle:${b.id}`}
                  plain
                  onPress={() => enqueueSetting($, settings, { key: 'disabled', id: b.id }, ui)}
                >
                  <Text color={isOn ? '#22c55e' : '#6b7280'}>{isOn ? '●' : '○'}</Text>
                  {' '}
                  {name}
                  <Text dimColor> · {isOn ? ui.on : ui.off}</Text>
                </Button>
              </Box>
            )
          })}
        </Box>

        <Box>
          <Text>🔊 {ui.sound}: </Text>
          <Button
            key="sound-toggle"
            plain
            onPress={() => enqueueSetting($, settings, { key: 'sound' }, ui)}
          >
            <Text color={soundOn ? '#22c55e' : '#6b7280'}>{soundOn ? '●' : '○'}</Text>
            {' '}
            <Text dimColor>{soundOn ? ui.on : ui.off}</Text>
          </Button>
        </Box>

        {chosenSound && (
          <Box flexDirection="column">
            <Text dimColor bold>🔊 {ui.sound.toUpperCase()}</Text>
            <Select
              key="sound-choice"
              label={ui.sound}
              value={chosenSound.id}
              options={soundChoices.map(c => ({ value: c.id, label: soundLabel(c.id, ui) }))}
              onSelect={id => enqueueSetting($, settings, { key: 'soundChoice', value: id }, ui,
                soundChoices.find(c => c.id === id))}
            />
          </Box>
        )}

        <Box flexDirection="column">
          <Text bold>{ui.approvals}: {permissions.count}</Text>
          {settingsSnapshot.path !== '' && !asking && (
            <Button key="reset-project" label={ui.resetProject} onPress={reset(false)} />
          )}
          {asking && <Button key="cancel-reset" label={ui.cancel} onPress={async () => {
            permissions.confirmReset = false
            await update($, permissionRevision, n => n + 1)
          }} />}
          <Button key={asking ? 'confirm-reset' : 'reset-all'}
            label={asking ? ui.confirmReset : ui.resetAll} onPress={reset(true)} />
        </Box>
        <Button key="close" variant="primary" label={ui.close} onPress={async () => {
          cancel(permissions)
          await $.ui.close({ id: PANE })
        }} />
        <Text dimColor>{ui.hint}</Text>
      </Box>
    )
  })
}
