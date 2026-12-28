import { test, expect } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import { uiStringsFor } from './locales'
import { audioRoute, playEngine } from './register'

const clip = { id: 'chime', file: 'assets/chime.wav' }
const current = () => true
const ctx = { deadline: 8000, current }
const root = `/opt/Звук ' "$ (test) #`
function gate() {
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  return { wait, release }
}
function exit(stdout = '', exitCode = 0, isStdoutTruncated = false) {
  return { stdout, exitCode, isStdoutTruncated, stderr: '', isStderrTruncated: false }
}
function host(platform?: string, surfaces = ['terminal'], flags = {}) {
  const argv: string[][] = [], timeouts: number[] = [], dirs: string[] = [], audio: string[] = []
  const replies: (() => Promise<ReturnType<typeof exit>>)[] = []
  const state = { now: 0, infoCalls: 0 }
  const session = {
    surfaces: async () => surfaces,
    info: async () => { state.infoCalls++; return { platform, ...flags } },
  }
  const clock = { now: async () => state.now }
  const player = { play: async ({ asset }: { asset: string }) => { audio.push(asset) } }
  const $ = { plugin: { root }, clock, session, audio: player, process: {
    async run(args: string[], opts: { timeoutMs: number; cwd: string }) {
      argv.push(args); timeouts.push(opts.timeoutMs); dirs.push(opts.cwd)
      const reply = replies.shift()
      if (!reply) throw Error('unexpected process')
      return reply()
    },
  } } as unknown as EngineInterface
  return { $, session, clock, player, state, argv, audio, timeouts, dirs, replies }
}

test('one route per surface set', async () => {
  for (const os of ['windows', 'wsl', 'linux']) expect(await audioRoute(host(os).$)).toBe(os)
  const empty = host('windows', [])
  expect(await audioRoute(empty.$)).toBe('skip')
  expect(empty.state.infoCalls).toBe(0)
  for (const h of [host(), host('unknown'), host('macos'), host('linux', ['mobile']),
    host('windows', ['terminal', 'desktop']), host('linux', undefined, { isHosted: true }),
    host('wsl', undefined, { isWorkspaceRemote: true })]) expect(await audioRoute(h.$)).toBe('engine')
  for (const key of ['surfaces', 'info'] as const) {
    const h = host('linux')
    h.session[key] = async () => { throw Error() }
    expect(await audioRoute(h.$)).toBe('engine')
  }
})

test('engine resolve or reject never starts a process', async () => {
  const h = host('macos')
  expect(await playEngine(h.$, clip, () => false)).toBe('skipped')
  expect(h.audio).toEqual([])
  expect(await playEngine(h.$, clip, current)).toBe('done')
  h.player.play = async ({ asset }) => { h.audio.push(asset); throw Error() }
  expect(await playEngine(h.$, clip, current)).toBe('failed')
  expect(h.audio).toEqual([clip.file, clip.file])
  expect(h.argv).toEqual([])
})

import { playLinux } from './register'

test('linux picks first available by extension', async () => {
  const other = ['ffplay', 'mpv', 'pw-play', 'paplay']
  for (const [ext, order] of Object.entries({
    MP3: ['mpg123', 'mpg321', 'ffplay', 'mpv', 'paplay', 'pw-play'],
    wav: ['paplay', 'aplay', 'pw-play', 'ffplay', 'mpv'], ogg: other, flac: other, aiff: other,
  })) {
    for (let i = 0; i < order.length; i++) {
      const h = host('linux'), file = `assets/My sound.${ext}`
      h.replies.push(async () => exit(['foreign', ...order.slice(i).reverse()].join('\n')), async () => exit())
      expect(await playLinux(h.$, { id: 'my sound', file }, ctx)).toBe('done')
      expect(h.argv.map(a => a[0])).toEqual(['sh', order[i]])
      expect(h.argv[0]?.slice(4)).toEqual(order)
      expect(h.argv[1]?.slice(-1)).toEqual([`${root}/${file}`])
      expect(h.dirs).toEqual([root, root])
    }
  }
})

test('player failure ends the chain', async () => {
  for (const result of [exit(), exit('other'), exit('aplay', 0, true), exit('aplay', 1)]) {
    const h = host('linux')
    h.replies.push(async () => result)
    expect(await playLinux(h.$, clip, ctx)).toBe('failed')
    expect(h.argv.length).toBe(1)
  }
  for (const fail of [async () => exit('', 1), async () => { throw Error('timeout') }]) {
    const h = host('linux')
    h.replies.push(async () => exit('mpv\naplay'), fail)
    expect(await playLinux(h.$, clip, ctx).catch(() => 'failed')).toBe('failed')
    expect(h.argv.map(a => a[0])).toEqual(['sh', 'aplay'])
  }
})

test('budget includes discovery and stale previews stop before launch', async () => {
  for (const delay of [1200, 8000, 9000]) {
    const h = host('linux'), entered = gate(), resume = gate()
    h.replies.push(async () => { h.state.now = delay; return exit('aplay') },
      async () => { entered.release(); await resume.wait; return exit() })
    let finished = false
    const pending = playLinux(h.$, clip, ctx).catch(() => 'failed').finally(() => { finished = true })
    if (delay < 8000) {
      await Promise.race([entered.wait, pending])
      expect(finished).toBe(false)
      resume.release()
    }
    expect(await pending).toBe(delay < 8000 ? 'done' : 'failed')
    expect(h.timeouts).toEqual(delay < 8000 ? [8000, 6800] : [8000])
  }
  const h = host('linux')
  let valid = true
  h.replies.push(async () => { h.clock.now = async () => { valid = false; return 100 }; return exit('aplay') })
  expect(await playLinux(h.$, clip, { ...ctx, current: () => valid })).toBe('skipped')
  expect(h.argv.length).toBe(1)
})

import { playMedia } from './register'

function script(args: string[] = []) {
  const bytes = atob(args[args.indexOf('-EncodedCommand') + 1] ?? '')
  let value = ''
  for (let i = 0; i < bytes.length; i += 2) value += String.fromCharCode(bytes.charCodeAt(i) + bytes.charCodeAt(i + 1) * 256)
  return value
}
function mediaPath(source: string) {
  const encoded = /FromBase64String\('([^']+)'\)/.exec(source)?.[1] ?? ''
  return new TextDecoder().decode(Uint8Array.from(atob(encoded), c => c.charCodeAt(0)))
}
const unc = `\\\\wsl.localhost\\Ubuntu\\home\\Имя ' $ #\\sample.mp3`

test('Windows waits for completion and passes the path as data', async () => {
  for (const path of [unc, `C:\\My Файлы\\$it's #1.wav`]) {
    const h = host('windows'), entered = gate(), resume = gate()
    h.replies.push(async () => { entered.release(); await resume.wait; return exit() })
    let done = false
    const pending = playMedia(h.$, path, false, ctx).finally(() => { done = true })
    await Promise.race([pending, entered.wait])
    expect(done).toBe(false)
    resume.release()
    expect(await pending).toBe('done')
    expect(h.argv[0]?.slice(0, 5)).toEqual(['powershell', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand'])
    const source = script(h.argv[0])
    expect(mediaPath(source)).toBe(path)
    expect(source.includes(path) || source.includes('Start-Sleep')).toBe(false)
    for (const token of ['add_MediaOpened', 'add_MediaEnded', 'add_MediaFailed', 'PushFrame', 'finally', '.Close()']) {
      expect(source.includes(token)).toBe(true)
    }
  }
})

test('only explicit unopened permits a fallback', async () => {
  const marker = 'QB_OPEN_FAILED'
  for (const reply of [exit('', 1), exit('', 21), exit(marker, 1), exit(marker, 21, true), exit(marker + '\r\n', 21)]) {
    const h = host('wsl')
    h.replies.push(async () => reply)
    expect(await playMedia(h.$, unc, true, ctx)).toBe(reply.exitCode === 21 && !reply.isStdoutTruncated && reply.stdout ? 'unopened' : 'failed')
    expect(h.argv.length).toBe(1)
  }
})

import { playSound } from './register'

const converted = async () => exit(unc + '\n')
const unopened = async () => exit('QB_OPEN_FAILED', 21)

test('WSL passes a converted path only and supplies the timer across interop', async () => {
  for (const path of ['C:\\Users\\A B\\chime.wav', unc]) {
    const h = host('wsl')
    h.replies.push(async () => { h.state.now = 300; return exit(path + '\r\n') }, async () => exit())
    expect(await playSound(h.$, clip, current)).toBe('done')
    expect(h.argv[0]).toEqual(['wslpath', '-w', `${root}/${clip.file}`])
    expect(h.argv[1]?.[0]).toBe('powershell.exe')
    const source = script(h.argv[1])
    expect(mediaPath(source)).toBe(path)
    expect(source.includes('FromMilliseconds(7450)')).toBe(true)
    expect(h.timeouts).toEqual([8000, 7700])
    expect(h.audio).toEqual([])
  }
})

test('WSL fallback at most once on path or opening failure', async () => {
  for (const result of [exit(''), exit('x.wav'), exit('C:relative'), exit('\\\\server'), exit(unc + '\nextra'),
    exit(unc, 0, true), exit('', 1)]) {
    const h = host('wsl')
    h.replies.push(async () => result, async () => exit())
    expect(await playSound(h.$, clip, current)).toBe('done')
    expect(h.argv.map(a => a[0])).toEqual(['wslpath', 'powershell.exe'])
    expect(h.argv[1]?.join(' ').includes('Asterisk')).toBe(true)
  }
  for (const delay of [2000, 7700]) {
    const h = host('wsl')
    h.replies.push(async () => { h.state.now = 300; return converted() },
      async () => { h.state.now += delay; return unopened() }, async () => exit('', 1))
    expect(await playSound(h.$, clip, current)).toBe('failed')
    expect(h.timeouts).toEqual(delay === 2000 ? [8000, 7700, 5700] : [8000, 7700])
  }
})

test('no retry on policy, missing interop, stale selection or ambiguous playback', async () => {
  for (const reason of ['policy', 'missing', 'timeout', 'partial', 'stale', 'windows']) {
    const h = host(reason === 'windows' ? 'windows' : 'wsl')
    let valid = true
    if (reason === 'policy') h.replies.push(async () => { throw Error('denied') })
    else if (reason !== 'windows') h.replies.push(converted)
    h.replies.push(async () => {
      if (reason === 'partial') return exit('', 1)
      if (reason === 'stale') valid = false
      if (!valid || reason === 'windows') return unopened()
      throw Error(reason)
    })
    expect(await playSound(h.$, clip, () => valid)).toBe(reason === 'stale' ? 'skipped' : 'failed')
    expect(h.argv.length).toBe(reason === 'policy' || reason === 'windows' ? 1 : 2)
    expect(h.audio).toEqual([])
  }
})

test('dispatch chooses one backend for the current surfaces', async () => {
  for (const h of [host('linux', ['desktop', 'terminal']), host('wsl', undefined, { isHosted: true }),
    host('windows', undefined, { isWorkspaceRemote: true }), host('macos'), host('unknown'), host()]) {
    expect(await playSound(h.$, clip, current)).toBe('done')
    expect(h.audio).toEqual([clip.file])
    expect(h.argv).toEqual([])
  }
  const linux = host('linux')
  linux.replies.push(async () => exit('paplay'), async () => exit())
  expect(await playSound(linux.$, clip, current)).toBe('done')
  expect(linux.argv.map(a => a[0])).toEqual(['sh', 'paplay'])
  expect(linux.audio).toEqual([])
  const none = host('linux', [])
  expect(await playSound(none.$, clip, current)).toBe('skipped')
  expect(none.argv).toEqual([])
  expect(none.audio).toEqual([])
})

import { register } from './register'

type Turn = ($: EngineInterface, event: { durationMs: number; isAborted?: boolean; agentId?: string },
  next: () => Promise<string>) => Promise<string>
function turnHandler() {
  let turn!: Turn
  register(((name: string, handler: Turn) => {
    if (name === 'turn.complete') turn = handler
  }) as unknown as Parameters<typeof register>[0], {})
  return turn
}

test('turn delegates exactly once even on audio and state errors', async () => {
  const turn = turnHandler()
  for (const mode of ['short', 'muted', 'agent', 'aborted', 'empty', 'fresh', 'missing', 'list error', 'state error', 'player error', 'normal', 'next error']) {
    const h = host('macos')
    let nextCalls = 0, spawns = 0, notices = 0, lists = 0
    Object.assign(h.$, {
      env: { get: async () => undefined }, process: { spawn: () => { spawns++ } },
      ui: { toast: () => { notices++ } },
      state: { get: async ({ key }: { key: string }) => {
        if (mode === 'state error') throw Error('private')
        return { version: 1, value: key === 'sound' ? mode !== 'muted' : mode === 'fresh' ? undefined : 'bell' }
      } },
      fs: { list: async () => {
        lists++
        if (mode === 'list error') throw Error('private')
        if (mode === 'empty') return []
        return mode === 'missing' ? ['attention.wav'] : ['bell.mp3', 'attention.wav']
      } },
    })
    if (mode === 'player error') h.player.play = async ({ asset }) => { h.audio.push(asset); throw Error('private') }
    const event = { durationMs: mode === 'short' ? 4999 : 5000, isAborted: mode === 'aborted', agentId: mode === 'agent' ? 'x' : undefined }
    const result = await turn(h.$, event, async () => {
      nextCalls++
      if (mode === 'next error') throw Error('next')
      return 'forwarded'
    }).catch((e: Error) => e.message)
    expect(nextCalls).toBe(1)
    expect(result).toBe(mode === 'next error' ? 'next' : 'forwarded')
    const filtered = ['short', 'muted', 'agent', 'aborted', 'state error'].includes(mode)
    expect(lists).toBe(filtered ? 0 : 1)
    expect(h.audio).toEqual(filtered || mode === 'empty' ? [] :
      [mode === 'fresh' || mode === 'missing' || mode === 'list error' ? 'assets/attention.wav' : 'assets/bell.mp3'])
    expect([spawns, notices]).toEqual([0, 0])
  }
})

test('preview errors use localized messages', async () => {
  expect(uiStringsFor(undefined, 'ru').previewFailed).toBe('Не удалось воспроизвести звук')
  expect(uiStringsFor(undefined, 'en').previewFailed).toBe('Could not play sound')
})

test('terminal surface changes while platform lookup is pending', async () => {
  for (const surfaces of [[], ['terminal', 'desktop']]) {
    const h = host('linux'), entered = gate(), resume = gate()
    h.session.info = async () => { entered.release(); await resume.wait; return { platform: 'linux' } }
    const pending = playSound(h.$, clip, current)
    await entered.wait
    h.session.surfaces = async () => surfaces
    resume.release()
    expect(await pending).toBe(surfaces.length ? 'done' : 'skipped')
    expect(h.argv).toEqual([])
    expect(h.audio).toEqual(surfaces.length ? [clip.file] : [])
  }
})

test('PowerShell launch uses remaining time after encoding and rechecks selection', async () => {
  for (const mode of ['expired', 'partial', 'stale']) {
    const h = host('windows')
    let valid = true, reads = 0
    h.clock.now = async () => {
      if (++reads === 1) return 0
      if (reads === 2) return mode === 'partial' ? 7900 : 7999
      if (mode === 'stale') valid = false
      return mode === 'expired' ? 8001 : 7999
    }
    h.replies.push(async () => exit())
    const result = await playSound(h.$, clip, () => valid)
    expect(h.timeouts).toEqual(mode === 'partial' ? [1] : [])
    expect(result).toBe(mode === 'expired' ? 'failed' : mode === 'stale' ? 'skipped' : 'done')
  }
})
