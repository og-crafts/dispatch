/**
 * Runs a comparison: every planned pair on an old and a new side, then diffs the two responses.
 *
 * The two sides never share anything: each has its own copy of the environment, collection variables, globals, run
 * variables and (through `jarFor`) cookie jar, so a token the old side logs in with never reaches the new side.
 * Setup requests run first on each side, any method; other writes run only when allowed.
 */
import { looksSecret, planPairs, scopeProblem, type Comparison, type PlannedPair, type Side } from './compare'
import { classify, diffPayloads, parsePath, rulesFor, type Classified, type DiffResult, type Json, type Payload, type Rule } from './jsonDiff'
import { Redactor } from './mcpLogs'
import { AUTH_SECRETS, HIDDEN } from './mcpWorkspace'
import { isSecretName } from './share'
import { execute, folderChain, isWriteMethod, prepareContext, sendOptions, type Pipeline, type RunContext } from './runtime'
import { fillAuth } from './auth'
import { effectiveAuth, scopeFor } from './prepare'
import { interpolate } from './vars'
import type { Transport } from './transport'
import { uid, type Auth, type Collection, type Environment, type Folder, type HistoryEntry, type KV, type RequestDef, type Settings, type TestResult } from './types'

export type SideName = 'old' | 'new'

export const isWrite = isWriteMethod

/** Whether sending this request counts as a write while writes are off: POST, PUT, PATCH, DELETE, and anything that
 * isn't plain HTTP (a browser login fills in forms and presses buttons). */
export const sendsWrite = (r: RequestDef | undefined): boolean => !!r && (r.protocol === 'http' ? isWrite(r.method) : true)

export interface SideResult {
  payload: Payload | null
  timeMs: number | null
  error: string | null
  /** Why it wasn't run: writes are off, what it points at is gone, its side's setup failed, or its pre-request script skipped it. */
  skipped: null | 'writes' | 'missing' | 'setup-failed' | 'script'
  tests: TestResult[]
  url: string
  method: string
}

export type PairState = 'matches' | 'expected' | 'new' | 'skipped' | 'error' | 'setup-ok' | 'setup-failed'

export interface PairResult {
  key: string; name: string; path: string; setup: boolean; explicit: boolean
  old: SideResult; new: SideResult
  differences: Classified[]; truncated: number; notes: string[]
  state: PairState
}

export interface CompareRunConfig {
  comparison: Comparison
  collections: Collection[]
  folders: Folder[]
  requests: RequestDef[]
  environments: Environment[]
  globals: KV[]
  settings: Settings
  history?: HistoryEntry[]
  allowWrites: boolean
  /** Pair keys to run (the pair view runs one); setup still runs first. */
  only?: string[]
  /** The cookie jar each side uses; without it each side gets a jar of its own for this run (never one in use elsewhere). */
  jarFor?: (side: SideName) => string
}

export interface CompareRunResult {
  pairs: PairResult[]
  /** Why nothing ran (an environment that's gone). */
  error: string | null
  setupFailed: Record<SideName, boolean>
  /** Each side's environment variables at the end, to save to that environment (null without one, and for both
   * when the two sides use the same environment: they would overwrite each other). */
  finalEnvironments: Record<SideName, KV[] | null>
  /** Each side's environment variables when the run started, to merge the changes into what is there now. */
  startEnvironments: Record<SideName, KV[] | null>
  durationMs: number
  stopped: 'done' | 'cancelled'
  /** Every secret value either side held during the run (secret or secret-named variables, including ones a login
   * set), for hiding them in reports. */
  secrets: string[]
}

const failedTests = (s: SideResult) => s.tests.some((t) => !t.passed)
/** A setup request failed on a side: an error, a failing test, gone, or skipped by its own script. */
const setupFailedOn = (s: SideResult) => !!s.error || !!s.skipped || failedTests(s)

export function pairState(r: Pick<PairResult, 'old' | 'new' | 'differences' | 'setup'>): PairState {
  if (r.setup) return setupFailedOn(r.old) || setupFailedOn(r.new) ? 'setup-failed' : 'setup-ok'
  if (r.old.skipped || r.new.skipped) return 'skipped'
  if (r.old.error || r.new.error || !r.old.payload || !r.new.payload) return 'error'
  if (r.differences.some((d) => d.state === 'new')) return 'new'
  if (r.differences.some((d) => d.state === 'expected')) return 'expected'
  return 'matches'
}

/** The raw diff of two payloads, kept per payload pair and list keys: a rule change re-runs only `classify`
 * (parsing and diffing a large payload again on every Accept would freeze the screen). */
const diffs = new WeakMap<Payload, WeakMap<Payload, { keys: string; d: DiffResult }>>()
function cachedDiff(oldP: Payload, newP: Payload, keys: Record<string, string>): DiffResult {
  const sig = JSON.stringify(Object.entries(keys).sort())
  let inner = diffs.get(oldP)
  if (!inner) diffs.set(oldP, (inner = new WeakMap()))
  const hit = inner.get(newP)
  if (hit && hit.keys === sig) return hit.d
  const d = diffPayloads(oldP, newP, keys)
  inner.set(newP, { keys: sig, d })
  return d
}

/** Diffs a pair's two payloads under the rules that apply to it. */
function diffPair(oldP: Payload, newP: Payload, all: Rule[], key: string) {
  const rules = rulesFor(all, key)
  const keys = Object.fromEntries(rules.flatMap((x) => (x.kind === 'arrayKey' ? [[x.path, x.key] as const] : [])))
  const d = cachedDiff(oldP, newP, keys)
  return { differences: classify(d, oldP, newP, rules), truncated: d.truncated, notes: d.notes }
}

/** A saved result rated again under the rules as they are now (after Accept or Ignore), without sending again.
 * Setup pairs and pairs without both payloads come back as they were. */
export function reclassifyPair(p: PairResult, rules: Rule[]): PairResult {
  if (p.setup || !p.old.payload || !p.new.payload || p.old.skipped || p.new.skipped) return p
  const out = { ...p, ...diffPair(p.old.payload, p.new.payload, rules, p.key) }
  return { ...out, state: pairState(out) }
}

/** What one side has during a run: its own copies, so nothing it sets or refreshes reaches the other side. OAuth
 * tokens refreshed while sending stay with the side (folders and collections in their copies, a request's in
 * `requestAuth`), so a side doesn't spend a rotating refresh token twice. Both sides still start from the same stored
 * token: with one token server and a rotating refresh token, the second side's refresh can be refused. */
interface SideState { environment: Environment | null; collections: Map<string, Collection>; folders: Folder[]; requestAuth: Map<string, Partial<Auth>>; globals: KV[]; locals: Map<string, string> }

const blank = (skipped: SideResult['skipped'] = null, error: string | null = null): SideResult =>
  ({ payload: null, timeMs: null, error, skipped, tests: [], url: '', method: '' })

const fromResponse = (r: { status: number; headers: [string, string][]; body: string }): Payload => ({ status: r.status, headers: r.headers, body: r.body })

export async function runComparison(cfg: CompareRunConfig, transport: Transport, pipeline: Pipeline, hooks: { onPair?: (r: PairResult, done: number, total: number, secrets: string[]) => void; signal?: AbortSignal } = {}): Promise<CompareRunResult> {
  const started = Date.now()
  const c = cfg.comparison
  const result: CompareRunResult = { pairs: [], error: null, setupFailed: { old: false, new: false }, finalEnvironments: { old: null, new: null }, startEnvironments: { old: null, new: null }, durationMs: 0, stopped: 'done', secrets: [] }
  const run = uid()
  const jarFor = cfg.jarFor ?? ((side: SideName) => `compare:${run}:${side}`)
  const envOf = (id: string | null) => (id ? cfg.environments.find((e) => e.id === id) : null)
  for (const [side, id] of [['old', c.oldEnvId], ['new', c.newEnvId]] as const) {
    if (id && !envOf(id)) { result.error = `The environment of the ${side} side no longer exists. Pick another one for this comparison.`; return result }
  }
  const state: Record<SideName, SideState> = {
    old: { environment: structuredClone(envOf(c.oldEnvId) ?? null), collections: new Map(cfg.collections.map((x) => [x.id, structuredClone(x)])), folders: structuredClone(cfg.folders), requestAuth: new Map(), globals: structuredClone(cfg.globals), locals: new Map() },
    new: { environment: structuredClone(envOf(c.newEnvId) ?? null), collections: new Map(cfg.collections.map((x) => [x.id, structuredClone(x)])), folders: structuredClone(cfg.folders), requestAuth: new Map(), globals: structuredClone(cfg.globals), locals: new Map() },
  }
  const byId = new Map(cfg.requests.map((r) => [r.id, r]))
  const secret = (v: KV) => !!v.value && (!!v.secret || heldName(v.key))
  const held = new Set<string>()
  /** Collects the secret values both sides hold now (a login may have just set one). */
  const secretsNow = () => {
    for (const s of [state.old, state.new]) {
      for (const v of [...(s.environment?.variables ?? []), ...[...s.collections.values()].flatMap((x) => x.variables), ...s.globals]) if (secret(v)) held.add(v.value)
      for (const [k, v] of s.locals) if (v && heldName(k)) held.add(v)
    }
    return [...held]
  }
  /** What a request was sent with: a token a script set and replaced within one pair is still known. */
  const keep = (v: string) => { if (v.trim().length >= 4 && !COMMON_WORD.test(v.trim())) held.add(v) }
  const heldFromSent = (headers: [string, string][]) => {
    for (const [k, v] of headers) {
      if (!v || !(SENT_SECRET.test(k) || heldName(k))) continue
      const bare = v.replace(/^(Bearer|Basic|Digest|Token)\s*/i, '')
      if (bare.trim()) { keep(v); keep(bare) }
    }
  }
  /** The credentials of the auth a request was sent with, filled in; an API key sent in the query as it was sent. */
  const heldFromAuth = (r: RequestDef, ctx: RunContext, sentUrl: string) => {
    const a = effectiveAuth(r, ctx.collection, folderChain(ctx.folders, r.folderId))
    if (!a) return
    const filled = fillAuth(a, (t) => interpolate(t, scopeFor(prepareContext(ctx, r))))
    for (const [k, v] of Object.entries(filled)) if (typeof v === 'string' && AUTH_SECRETS.has(k)) keep(v)
    if (filled.kind === 'apikey' && filled.in === 'query' && filled.key) {
      try { const v = new URL(sentUrl).searchParams.get(filled.key); if (v) keep(v) } catch { /* not a URL */ }
    }
  }

  const scope = scopeProblem(c, cfg)
  if (scope) { result.error = scope; return result }
  let plan = planPairs(c, cfg)
  if (cfg.only) { const only = new Set(cfg.only); plan = plan.filter((p) => p.setup || only.has(p.key)) }
  plan = [...plan.filter((p) => p.setup), ...plan.filter((p) => !p.setup)]

  async function send(saved: RequestDef, side: SideName, setup: boolean): Promise<SideResult> {
    const s = state[side]
    const refreshed = s.requestAuth.get(saved.id)
    const r = refreshed ? { ...saved, auth: { ...saved.auth, ...refreshed } } : saved
    const ctx: RunContext = {
      collection: r.collectionId ? s.collections.get(r.collectionId) ?? null : null,
      folders: s.folders, environment: s.environment, globals: s.globals, locals: s.locals, sideJar: jarFor(side),
      readOnly: !setup && !cfg.allowWrites,
    }
    const x = await execute(r, ctx, transport, sendOptions(r, cfg.settings, hooks.signal), pipeline)
    if (ctx.locals) s.locals = ctx.locals // scripts replace the map (dx.vars)
    // A refreshed OAuth token: the pipeline put it in ctx (folder, collection) or handed it back (request).
    s.folders = ctx.folders
    if (ctx.collection) s.collections.set(ctx.collection.id, ctx.collection)
    if (x.authUpdate?.owner === 'request') s.requestAuth.set(r.id, { ...refreshed, ...x.authUpdate.patch })
    for (const v of Object.values(x.authUpdate?.patch ?? {})) if (typeof v === 'string') keep(v)
    if (x.changes.environment && s.environment) s.environment = { ...s.environment, variables: x.changes.environment }
    if (x.changes.collection && ctx.collection) s.collections.set(ctx.collection.id, { ...ctx.collection, variables: x.changes.collection })
    if (x.changes.globals) s.globals = x.changes.globals
    heldFromSent(x.sent.headers)
    heldFromAuth(r, { ...ctx, environment: s.environment, globals: s.globals, locals: s.locals }, x.sent.url)
    secretsNow()
    return {
      payload: x.response ? fromResponse(x.response) : null, timeMs: x.response?.timeMs ?? null,
      error: x.skipped || x.writeBlocked ? null : x.error, skipped: x.writeBlocked ? 'writes' : x.skipped ? 'script' : null, tests: x.tests, url: x.sent.url, method: x.sent.method,
    }
  }

  async function runSide(sd: Side, side: SideName, setup: boolean): Promise<SideResult> {
    switch (sd.kind) {
      case 'payload': return { ...blank(), payload: { status: sd.status, headers: sd.headers, body: sd.body } }
      case 'example': {
        const ex = byId.get(sd.requestId)?.examples.find((e) => e.id === sd.exampleId)
        return ex ? { ...blank(), payload: { status: ex.status, headers: ex.headers, body: ex.body } } : blank('missing')
      }
      case 'history': {
        const h = cfg.history?.find((e) => e.id === sd.historyId)
        return h?.response ? { ...blank(), payload: fromResponse(h.response), timeMs: h.response.timeMs } : blank('missing')
      }
      case 'request': {
        const r = byId.get(sd.requestId)
        if (!r) return blank('missing')
        if (!setup && result.setupFailed[side]) return blank('setup-failed')
        return send(r, side, setup)
      }
    }
  }

  /** What a side would send, for the write gate: browser logins and other protocols count as writes. */
  const writes = (sd: Side) => sendsWrite(sd.kind === 'request' ? byId.get(sd.requestId) : undefined)

  for (const p of plan) {
    if (hooks.signal?.aborted) { result.stopped = 'cancelled'; break }
    const r = await runPair(p)
    result.pairs.push(r)
    hooks.onPair?.(r, result.pairs.length, plan.length, secretsNow())
  }
  if (hooks.signal?.aborted && result.pairs.length < plan.length) result.stopped = 'cancelled'
  if (!(c.oldEnvId && c.oldEnvId === c.newEnvId)) result.finalEnvironments = { old: state.old.environment?.variables ?? null, new: state.new.environment?.variables ?? null }
  result.startEnvironments = { old: envOf(c.oldEnvId)?.variables ?? null, new: envOf(c.newEnvId)?.variables ?? null }
  result.durationMs = Date.now() - started
  result.secrets = secretsNow()
  return result

  async function runPair(p: PlannedPair): Promise<PairResult> {
    const base = { key: p.key, name: p.name, path: p.path, setup: p.setup, explicit: p.explicit, differences: [] as Classified[], truncated: 0, notes: [] as string[] }
    if (!p.setup && !cfg.allowWrites && (writes(p.old) || writes(p.new))) {
      const out = { ...base, old: blank('writes'), new: blank('writes') }
      return { ...out, state: pairState(out) }
    }
    const oldR = await runSide(p.old, 'old', p.setup)
    const newR = await runSide(p.new, 'new', p.setup)
    const out: Omit<PairResult, 'state'> = { ...base, old: oldR, new: newR }
    if (p.setup) {
      const st = pairState(out)
      if (setupFailedOn(oldR)) result.setupFailed.old = true
      if (setupFailedOn(newR)) result.setupFailed.new = true
      return { ...out, state: st }
    }
    if (oldR.payload && newR.payload && !oldR.skipped && !newR.skipped) Object.assign(out, diffPair(oldR.payload, newR.payload, c.rules, p.key))
    return { ...out, state: pairState(out) }
  }
}

// ---------- words and reports (the report screen and the CLI) ----------

const SKIPPED: Record<NonNullable<SideResult['skipped']>, string> = { writes: 'writes off', missing: 'missing', 'setup-failed': 'setup failed', script: 'skipped by its script' }

const sideStatus = (s: SideResult) => s.skipped ? SKIPPED[s.skipped] : s.error ? 'error' : s.tests.some((t) => !t.passed) ? 'test failed' : s.payload ? String(s.payload.status) : '—'

/** What a pair's result says, in a few words: "matches", "2 new", "skipped (writes off)", "old 200 · new 401". */
export function pairStateText(r: PairResult): string {
  switch (r.state) {
    case 'setup-ok': case 'setup-failed': return `old ${sideStatus(r.old)} · new ${sideStatus(r.new)}`
    case 'matches': return 'matches'
    case 'expected': return 'expected only'
    case 'new': return `${r.differences.filter((d) => d.state === 'new').length} new`
    case 'skipped': return `skipped (${SKIPPED[(r.old.skipped ?? r.new.skipped)!]})`
    case 'error': return 'error'
  }
}

/** What reports leave out: values that look like secrets, and these known secret values wherever they appear (the
 * CLI passes every secret variable's value). */
export interface ReportOptions { known?: Iterable<string> }

type Scrub = { value: (path: string, v: Json | undefined, also?: string) => Json | undefined; path: (p: string) => string; text: (s: string) => string }

/** A path that leads into a secret: any field on the way named like one (`session.id`, `credentials[0].value`),
 * or a list item picked by a secret-named key. */
function secretPath(path: string): boolean {
  return parsePath(path).some((s) => (typeof s === 'string' ? isSecretName(s) : typeof s === 'object' && isSecretName(s.key)))
}

const SENT_SECRET = /^(authorization|proxy-authorization|cookie|x-api-key|api-key|x-auth-token)$/i
/** Words that make a variable a secret in a run, besides the usual secret names (`authHeader`, `jwt`, `sid`). */
const HELD_WORDS = new Set(['jwt', 'bearer'])
/** `auth` alone is too common (`authDomain`, `authType`): it counts as the whole name, the last word (`basicAuth`) or
 * before header/value/key/string (`authHeader`); `sid` only as the whole name (`accountSid` is an account id). */
const AUTH_NEXT = new Set(['header', 'value', 'key', 'string'])
/** A name that holds an address, not a secret (`tokenUrl`): hiding its value would hide every URL in a report. */
const ADDRESS_NAME = /(url|uri|endpoint|host)$/i
/** A run variable whose value reports hide wherever it appears. */
export function heldName(k: string): boolean {
  if (ADDRESS_NAME.test(k)) return false
  if (isSecretName(k)) return true
  const w = k.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  if (w.some((x) => HELD_WORDS.has(x))) return true
  if (w.length === 1 && w[0] === 'sid') return true
  return w.some((x, i) => x === 'auth' && (i === w.length - 1 || AUTH_NEXT.has(w[i + 1])))
}
/** Whole values too common to be a secret on their own. */
const COMMON_WORD = /^(true|false|null|bearer|basic|digest|token)$/i
/** Query parameters that carry a credential without a secret-looking name (`?key=`, OAuth `?code=`). */
const SECRET_QUERY = /([?&](?:key|code|sig)=)(?!<hidden>)[^&#\s"'<>]+/gi

/** Hides secrets in a difference: values on a secret path or under a secret-named field whole (at any depth), token
 * patterns and known values inside strings, and the parts of a path that are secrets themselves (an item's
 * `[token=…]`, a map keyed by an API key). */
function scrubber(o: ReportOptions = {}): Scrub {
  const known = [...(o.known ?? [])]
  const red = new Redactor(known)
  // A whole value equal to a known secret, also a short one or a number (an OTP), which the Redactor doesn't look for.
  const exact = new Set(known.map((v) => v.trim()).filter((v) => v.length >= 4 && !COMMON_WORD.test(v)))
  // Patterns and known values found in the same text, so one can't leave part of the other.
  const clean = (t: string) => red.clean(t).replace(SECRET_QUERY, `$1${HIDDEN}`)
  const leaf = (key: string | null, x: Json): Json =>
    (looksSecret(key, x) || ((typeof x === 'string' || typeof x === 'number') && exact.has(String(x).trim())) ? HIDDEN : typeof x === 'string' ? clean(x) : x)
  const walk = (x: Json, key: string | null): Json => {
    if (x === null || typeof x !== 'object') return leaf(key, x)
    if (Array.isArray(x)) return x.map((y) => walk(y, key)) // items keep their list's name
    return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, isSecretName(k) && y !== null ? HIDDEN : walk(y, k)]))
  }
  const path = (p: string) => clean(p
    .replace(/\[([^=\]]+)=((?:[^\]"]|"(?:[^"\\]|\\.)*")*)\]/g, (m, k: string) => (isSecretName(k) ? `[${k}=${HIDDEN}]` : m))
    .split('.').map((seg) => (seg && looksSecret(null, seg.replace(/\[.*$/, '')) ? HIDDEN : seg)).join('.'))
  return {
    text: clean,
    path,
    value: (p, v, also) => {
      if (v === undefined || v === null) return v
      if (secretPath(p) || (also !== undefined && secretPath(also))) return HIDDEN
      const last = parsePath(p).filter((x): x is string => typeof x === 'string').at(-1) ?? null
      return walk(v, last)
    },
  }
}

/** Text (an error, a URL) with token patterns and known secret values hidden. */
export const scrubText = (s: string, o?: ReportOptions): string => scrubber(o).text(s)

const cut = (v: unknown) => { const s = v === undefined ? '(missing)' : JSON.stringify(v); return s.length > 80 ? `${s.slice(0, 79)}…` : s }

function lineWith(d: Classified, x: Scrub): string {
  const v = (y: Json | undefined) => cut(x.value(d.path, y))
  const at = x.path(d.path)
  switch (d.kind) {
    case 'renamed': return `${at} → ${x.path(d.to ?? '')} (renamed)`
    case 'body': return `${at}: the bodies differ`
    case 'added': return `${at}: (missing) → ${v(d.new)}`
    case 'removed': return `${at}: ${v(d.old)} → (missing)`
    default: return `${at}: ${v(d.old)} → ${v(d.new)}`
  }
}

/** One difference as a line: `path: old → new`, values cut to 80 characters and secrets hidden. */
export function differenceLine(d: Classified, o?: ReportOptions): string {
  return lineWith(d, scrubber(o))
}

/** Why a pair's sides failed, for reports. */
const errorText = (r: PairResult) => [r.old.error && `old: ${r.old.error}`, r.new.error && `new: ${r.new.error}`].filter(Boolean).join('; ') || 'no response'

/** A JSON report without payloads (they can be large and may hold secrets). Ignored differences carry no values
 * (that is where cookies and session tokens end up); the others have secrets hidden. */
export function compareToJson(r: CompareRunResult, name: string, o?: ReportOptions): string {
  const x = scrubber(o)
  const side = (s: SideResult) => ({ method: s.method, url: x.text(s.url), status: s.payload?.status ?? null, timeMs: s.timeMs, error: s.error && x.text(s.error), skipped: s.skipped,
    tests: s.tests.map((t) => ({ ...t, name: x.text(t.name), error: t.error && x.text(t.error) })) })
  const diff = ({ lines: _l, old, new: nw, ...raw }: Classified) => {
    const d = { ...raw, path: x.path(raw.path), ...(raw.to !== undefined && { to: x.path(raw.to) }) }
    return d.state === 'ignored' ? d : { ...d, ...(old !== undefined && { old: x.value(raw.path, old, raw.to) }), ...(nw !== undefined && { new: x.value(raw.path, nw, raw.to) }) }
  }
  return JSON.stringify({
    name, durationMs: r.durationMs, stopped: r.stopped, error: r.error, setupFailed: r.setupFailed,
    pairs: r.pairs.map((p) => ({ key: p.key, name: p.name, path: p.path, setup: p.setup, explicit: p.explicit, state: p.state, summary: pairStateText(p), old: side(p.old), new: side(p.new),
      differences: p.differences.map(diff), truncated: p.truncated, notes: p.notes.map(x.path) })),
  }, null, 2)
}

const xml = (s: string) => s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!)

/** JUnit: one test case per pair; new differences and failed setup are failures, errors are errors. */
export function compareToJUnit(r: CompareRunResult, name: string, o?: ReportOptions): string {
  const x = scrubber(o)
  const cases = r.pairs.map((p) => {
    const time = (((p.old.timeMs ?? 0) + (p.new.timeMs ?? 0)) / 1000).toFixed(3)
    const fresh = p.differences.filter((d) => d.state === 'new')
    const inner = p.state === 'new' ? `<failure message="${fresh.length} new difference${fresh.length === 1 ? '' : 's'}">${xml(fresh.map((d) => lineWith(d, x)).join('\n'))}</failure>`
      : p.state === 'setup-failed' ? `<failure message="setup failed">${xml(pairStateText(p))}</failure>`
        : p.state === 'error' ? `<error message="${xml(x.text(errorText(p)))}"/>`
          : p.state === 'skipped' ? `<skipped message="${xml(SKIPPED[(p.old.skipped ?? p.new.skipped)!])}"/>` : ''
    return `    <testcase name="${xml(p.setup ? `Setup: ${p.name}` : p.name)}" classname="${xml(p.path || name)}" time="${time}">${inner}</testcase>`
  })
  const failures = r.pairs.filter((p) => p.state === 'new' || p.state === 'setup-failed').length
  const errors = r.pairs.filter((p) => p.state === 'error').length + (r.error ? 1 : 0)
  const skipped = r.pairs.filter((p) => p.state === 'skipped').length
  const head = `tests="${r.pairs.length}" failures="${failures}" errors="${errors}" skipped="${skipped}" time="${(r.durationMs / 1000).toFixed(3)}"`
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="${xml(name)}" ${head}>\n  <testsuite name="${xml(name)}" ${head}>\n${cases.join('\n')}${r.error ? `\n    <testcase name="comparison" classname="${xml(name)}" time="0"><error message="${xml(r.error)}"/></testcase>` : ''}\n  </testsuite>\n</testsuites>\n`
}
