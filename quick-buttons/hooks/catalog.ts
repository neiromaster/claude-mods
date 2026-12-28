export interface CatalogEntry {
  id: string
  kind: 'prompt' | 'pane'
  title: string
  titles: Record<string, string>
  text?: string
  texts?: Record<string, string>
  command?: string
}

export interface HudButton {
  id: string
  kind: CatalogEntry['kind']
  label: string
  submit: string
  command?: string
}

// Strict normalization: invalid entries are dropped, unknown fields are stripped.
export function normalizeCatalog(raw: unknown, project = false): CatalogEntry[] {
  if (!Array.isArray(raw)) return []
  const out: CatalogEntry[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const o = item as Record<string, unknown>
    // title is optional: an id-only entry inherits the rest from lower layers
    // at merge time (label falls back to the id while nothing provides one).
    const id = typeof o.id === 'string' && o.id !== '' ? o.id : undefined
    if (!id) continue
    const title = typeof o.title === 'string' ? o.title : ''
    const titles: Record<string, string> = {}
    if (typeof o.titles === 'object' && o.titles !== null) {
      for (const [lg, v] of Object.entries(o.titles as Record<string, unknown>)) {
        if (typeof v === 'string') titles[lg] = v
      }
    }
    out.push({
      id,
      kind: 'prompt',
      title,
      titles,
      text: typeof o.text === 'string' ? o.text : undefined,
      texts:
        typeof o.texts === 'object' && o.texts !== null
          ? (Object.fromEntries(
              Object.entries(o.texts as Record<string, unknown>).filter(
                ([, v]) => typeof v === 'string',
              ),
            ) as Record<string, string>)
          : undefined,
      // An explicit but invalid project command is a blocked action, not
      // a reorder or permission to fall back to an inherited action.
      command: typeof o.command === 'string' && o.command !== '' ? o.command
        : project && 'command' in o ? '' : undefined,
    })
  }
  return out
}

// show toggles: show[id] === false hides the button; undefined/true and
// unknown keys keep it. Order follows the catalog.
// Submit text: texts[lang] -> text -> label in the active language; command beats all.
export function buttonsFor(
  catalog: CatalogEntry[],
  lang: string | undefined,
  show: Record<string, boolean | undefined> | undefined,
): HudButton[] {
  const langKey = lang ?? 'en'
  const result: HudButton[] = []
  for (const b of catalog) {
    if (show?.[b.id] === false) continue
    const label = b.titles[langKey] ?? (b.title || b.id)
    const submit = b.command ? '/' + b.command : (b.texts?.[langKey] ?? b.text ?? label)
    result.push(
      b.command
        ? { id: b.id, kind: b.kind, label, submit, command: b.command }
        : { id: b.id, kind: b.kind, label, submit },
    )
  }
  return result
}

// Catalog layers: built-in (fallback) -> shipped buttons.json -> global
// (~/.claude) -> project (.claude). Later layers override scalar fields by
// id, deep-merge the per-language maps (titles/texts) by language key, and
// append new ids. The topmost non-empty layer defines the button order; ids
// found only in lower layers are appended after it, in their own order.
export function mergeCatalogs(layers: CatalogEntry[][]): CatalogEntry[] {
  const byId = new Map<string, CatalogEntry>()
  for (const layer of layers) {
    for (const b of layer) {
      const prev = byId.get(b.id)
      if (!prev) {
        byId.set(b.id, b)
        continue
      }
      byId.set(b.id, {
        id: prev.id,
        kind: b.kind,
        title: b.title || prev.title,
        titles: { ...prev.titles, ...b.titles },
        text: b.text ?? prev.text,
        texts: b.texts ? { ...(prev.texts ?? {}), ...b.texts } : prev.texts,
        command: b.command ?? prev.command,
      })
    }
  }
  // The topmost non-empty layer defines the button order; ids found only in
  // lower layers are appended after it, in their own order.
  let orderRef: CatalogEntry[] | undefined
  for (let i = layers.length - 1; i >= 0; i--) {
    if (layers[i]!.length > 0) {
      orderRef = layers[i]!
      break
    }
  }
  if (!orderRef) return []

  const orderIds = new Set(orderRef.map(b => b.id))
  const result: CatalogEntry[] = []
  for (const id of orderIds) {
    const entry = byId.get(id)
    if (entry) result.push(entry)
  }
  for (const [id, entry] of byId) {
    if (!orderIds.has(id)) result.push(entry)
  }
  return result
}

// ---- Command trust (project layer) ----

type CommandTrust = 'trusted' | 'project'
export type CatalogLayer = { trust: CommandTrust; entries: CatalogEntry[] }

export function resolveCatalog(layers: CatalogLayer[]) {
  return { entries: mergeCatalogs(layers.map(l => l.entries)), project: projectIds(layers) }
}

// A layer entry that carries no payload of its own: a pure reorder entry.
// Anything else — a title, texts, a command — is a definition, not a reorder.
function isPureReorder(b: CatalogEntry): boolean {
  return (
    b.command === undefined &&
    b.text === undefined &&
    b.texts === undefined &&
    b.title === '' &&
    Object.keys(b.titles).length === 0
  )
}

export function projectIds(layers: CatalogLayer[]): Set<string> {
  const trusted = new Set<string>()
  const project = new Set<string>()
  for (const layer of layers) {
    for (const entry of layer.entries) {
      if (layer.trust === 'trusted') trusted.add(entry.id)
      else if (!trusted.has(entry.id) || !isPureReorder(entry)) project.add(entry.id)
    }
  }
  project.delete('settings')
  return project
}

export type CatalogSnapshot = {
  path: string
  bytes: string
  status: 'present' | 'invalid' | 'absent' | 'unknown'
  entries: CatalogEntry[]
  project: Set<string>
}
export type Action = { id: string; label: string; project: boolean } & (
  | { kind: 'command'; raw: string; text?: never }
  | { kind: 'text'; text: string; raw?: never }
)

export function actionFor(snapshot: CatalogSnapshot, id: string, lang: string): Action | undefined {
  const entry = snapshot.entries.find(b => b.id === id)
  if (!entry || id === 'settings') return undefined
  const button = buttonsFor([entry], lang, undefined)[0]!
  const common = { id, label: button.label, project: snapshot.project.has(id) }
  return entry.command !== undefined ? { ...common, kind: 'command', raw: entry.command }
    : { ...common, kind: 'text', text: button.submit }
}

export function decodeBytes(bytes: string): Uint8Array {
  const binary = atob(bytes)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

export function projectRoot(cwd?: string): string {
  if (!cwd || !/^(?:\/|[A-Za-z]:[\\/])/.test(cwd)) return ''
  const path = cwd.startsWith('/') ? cwd : cwd.replace(/\\/g, '/')
  if (path.split('/').some(s => s === '.' || s === '..')) return ''
  return path.replace(/\/+$/, '') + '/.claude'
}

export type CatalogInput = { path: string; state: 'no-path' | 'absent' | 'error' | 'read'; raw: string }
export type MutableInputs = { global: CatalogInput; project: CatalogInput }

export function parseTrusted(text: string): CatalogEntry[] | undefined {
  try {
    const parsed = JSON.parse(text)
    return Array.isArray(parsed?.buttons) ? normalizeCatalog(parsed.buttons) : undefined
  } catch { return undefined }
}

export function resolveInputs(shipped: CatalogEntry[], { global, project }: MutableInputs) {
  const layers: CatalogLayer[] = [{ trust: 'trusted', entries: shipped }]
  let reusable = global.state !== 'error' && project.state !== 'error'
  if (global.state === 'read') {
    const entries = parseTrusted(global.raw)
    if (entries) layers.push({ trust: 'trusted', entries })
    else reusable = false
  }
  let status: CatalogSnapshot['status'] = project.state === 'absent' ? 'absent' : 'unknown'
  if (project.state === 'read') {
    status = 'invalid'
    try {
      const raw = JSON.parse(new TextDecoder().decode(decodeBytes(project.raw)))
      if (Array.isArray(raw?.buttons)) {
        layers.push({ trust: 'project', entries: normalizeCatalog(raw.buttons, true) })
        status = 'present'
      }
    } catch { /* Preserve invalid bytes for observation. */ }
    if (status === 'invalid') reusable = false
  }
  const snapshot: CatalogSnapshot = { path: project.path, status, bytes: project.raw, ...resolveCatalog(layers) }
  return { snapshot, reusable }
}
