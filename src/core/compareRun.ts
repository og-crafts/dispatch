/**
 * Runs a comparison: every planned pair on an old and a new side, then diffs the two responses.
 *
 * The two sides never share anything: each has its own copy of the environment, collection variables, globals, run
 * variables and (through `jarFor`) cookie jar, so a token the old side logs in with never reaches the new side.
 * Setup requests run first on each side, any method; other writes run only when allowed.
 */
import { planPairs, type Comparison, type PlannedPair, type Side } from './compare'
import { classify, diffPayloads, rulesFor, type Classified, type Payload } from './jsonDiff'
import { execute, sendOptions, type Pipeline, type RunContext } from './runtime'
import type { Transport } from './transport'
import type { Collection, Environment, Folder, HistoryEntry, KV, RequestDef, Settings, TestResult } from './types'

export type SideName = 'old' | 'new'

export const isWrite = (method: string) => !['GET', 'HEAD'].includes(method.toUpperCase())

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
  /** The cookie jar each side uses. */
  jarFor?: (side: SideName) => string
}

export interface CompareRunResult {
  pairs: PairResult[]
  /** Why nothing ran (an environment that's gone). */
  error: string | null
  setupFailed: Record<SideName, boolean>
  /** Each side's environment variables at the end (null without an environment), to save to that environment. */
  finalEnvironments: Record<SideName, KV[] | null>
  durationMs: number
  stopped: 'done' | 'cancelled'
}

const failedTests = (s: SideResult) => s.tests.some((t) => !t.passed)

export function pairState(r: Pick<PairResult, 'old' | 'new' | 'differences' | 'setup'>): PairState {
  if (r.setup) return r.old.error || r.new.error || r.old.skipped === 'missing' || r.new.skipped === 'missing' || failedTests(r.old) || failedTests(r.new) ? 'setup-failed' : 'setup-ok'
  if (r.old.skipped || r.new.skipped) return 'skipped'
  if (r.old.error || r.new.error || !r.old.payload || !r.new.payload) return 'error'
  if (r.differences.some((d) => d.state === 'new')) return 'new'
  if (r.differences.some((d) => d.state === 'expected')) return 'expected'
  return 'matches'
}

interface SideState { environment: Environment | null; collections: Map<string, Collection>; globals: KV[]; locals: Map<string, string> }

const blank = (skipped: SideResult['skipped'] = null, error: string | null = null): SideResult =>
  ({ payload: null, timeMs: null, error, skipped, tests: [], url: '', method: '' })

const fromResponse = (r: { status: number; headers: [string, string][]; body: string }): Payload => ({ status: r.status, headers: r.headers, body: r.body })

export async function runComparison(cfg: CompareRunConfig, transport: Transport, pipeline: Pipeline, hooks: { onPair?: (r: PairResult, done: number, total: number) => void; signal?: AbortSignal } = {}): Promise<CompareRunResult> {
  const started = Date.now()
  const c = cfg.comparison
  const result: CompareRunResult = { pairs: [], error: null, setupFailed: { old: false, new: false }, finalEnvironments: { old: null, new: null }, durationMs: 0, stopped: 'done' }
  const envOf = (id: string | null) => (id ? cfg.environments.find((e) => e.id === id) : null)
  for (const [side, id] of [['old', c.oldEnvId], ['new', c.newEnvId]] as const) {
    if (id && !envOf(id)) { result.error = `The environment of the ${side} side no longer exists. Pick another one for this comparison.`; return result }
  }
  const state: Record<SideName, SideState> = {
    old: { environment: structuredClone(envOf(c.oldEnvId) ?? null), collections: new Map(cfg.collections.map((x) => [x.id, structuredClone(x)])), globals: structuredClone(cfg.globals), locals: new Map() },
    new: { environment: structuredClone(envOf(c.newEnvId) ?? null), collections: new Map(cfg.collections.map((x) => [x.id, structuredClone(x)])), globals: structuredClone(cfg.globals), locals: new Map() },
  }
  const byId = new Map(cfg.requests.map((r) => [r.id, r]))

  let plan = planPairs(c, cfg)
  if (cfg.only) { const only = new Set(cfg.only); plan = plan.filter((p) => p.setup || only.has(p.key)) }
  plan = [...plan.filter((p) => p.setup), ...plan.filter((p) => !p.setup)]

  async function send(r: RequestDef, side: SideName): Promise<SideResult> {
    const s = state[side]
    const ctx: RunContext = {
      collection: r.collectionId ? s.collections.get(r.collectionId) ?? null : null,
      folders: cfg.folders, environment: s.environment, globals: s.globals, locals: s.locals, sideJar: cfg.jarFor?.(side),
    }
    const x = await execute(r, ctx, transport, sendOptions(r, cfg.settings, hooks.signal), pipeline)
    if (x.changes.environment && s.environment) s.environment = { ...s.environment, variables: x.changes.environment }
    if (x.changes.collection && ctx.collection) s.collections.set(ctx.collection.id, { ...ctx.collection, variables: x.changes.collection })
    if (x.changes.globals) s.globals = x.changes.globals
    return {
      payload: x.response ? fromResponse(x.response) : null, timeMs: x.response?.timeMs ?? null,
      error: x.skipped ? null : x.error, skipped: x.skipped ? 'script' : null, tests: x.tests, url: x.sent.url, method: x.sent.method,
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
        return send(r, side)
      }
    }
  }

  const methodOf = (sd: Side) => (sd.kind === 'request' ? byId.get(sd.requestId)?.method ?? 'GET' : 'GET')

  for (const p of plan) {
    if (hooks.signal?.aborted) { result.stopped = 'cancelled'; break }
    const r = await runPair(p)
    result.pairs.push(r)
    hooks.onPair?.(r, result.pairs.length, plan.length)
  }
  if (hooks.signal?.aborted && result.pairs.length < plan.length) result.stopped = 'cancelled'
  result.finalEnvironments = { old: state.old.environment?.variables ?? null, new: state.new.environment?.variables ?? null }
  result.durationMs = Date.now() - started
  return result

  async function runPair(p: PlannedPair): Promise<PairResult> {
    const base = { key: p.key, name: p.name, path: p.path, setup: p.setup, explicit: p.explicit, differences: [] as Classified[], truncated: 0, notes: [] as string[] }
    if (!p.setup && !cfg.allowWrites && (isWrite(methodOf(p.old)) || isWrite(methodOf(p.new)))) {
      const out = { ...base, old: blank('writes'), new: blank('writes') }
      return { ...out, state: pairState(out) }
    }
    const oldR = await runSide(p.old, 'old', p.setup)
    const newR = await runSide(p.new, 'new', p.setup)
    const out: Omit<PairResult, 'state'> = { ...base, old: oldR, new: newR }
    if (p.setup) {
      const st = pairState(out)
      if (st === 'setup-failed') {
        if (oldR.error || oldR.skipped === 'missing' || failedTests(oldR)) result.setupFailed.old = true
        if (newR.error || newR.skipped === 'missing' || failedTests(newR)) result.setupFailed.new = true
      }
      return { ...out, state: st }
    }
    if (oldR.payload && newR.payload && !oldR.skipped && !newR.skipped) {
      const rules = rulesFor(c.rules, p.key)
      const keys = Object.fromEntries(rules.flatMap((x) => (x.kind === 'arrayKey' ? [[x.path, x.key] as const] : [])))
      const d = diffPayloads(oldR.payload, newR.payload, keys)
      out.differences = classify(d, oldR.payload, newR.payload, rules)
      out.truncated = d.truncated
      out.notes = d.notes
    }
    return { ...out, state: pairState(out) }
  }
}
