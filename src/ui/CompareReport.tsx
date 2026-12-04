import { useState } from 'react'
import type { Comparison, ExplicitPair, PlannedPair, Side } from '../core/compare'
import type { PairResult, SideResult } from '../core/compareRun'
import { uid } from '../core/types'
import { writesWarning } from './CompareSettings'
import type { WorkspaceApi } from './useWorkspace'

type Filter = 'all' | 'new' | 'expected' | 'matches' | 'skipped' | 'error'

const SKIPPED: Record<NonNullable<SideResult['skipped']>, string> = { writes: 'writes off', missing: 'missing', 'setup-failed': 'setup failed', script: 'skipped by its script' }

const sideStatus = (s: SideResult) => s.skipped ? SKIPPED[s.skipped] : s.error ? 'error' : s.tests.some((t) => !t.passed) ? 'test failed' : s.payload ? String(s.payload.status) : '—'

/** What a report row says about its pair. */
export function stateText(r: PairResult | undefined, running: boolean): string {
  if (!r) return running ? 'waiting' : 'not run'
  switch (r.state) {
    case 'setup-ok': case 'setup-failed': return `old ${sideStatus(r.old)} · new ${sideStatus(r.new)}`
    case 'matches': return 'matches'
    case 'expected': return 'expected only'
    case 'new': return `${r.differences.filter((d) => d.state === 'new').length} new`
    case 'skipped': return `skipped (${SKIPPED[(r.old.skipped ?? r.new.skipped)!]})`
    case 'error': return 'error'
  }
}

const tone = (r: PairResult | undefined) => !r ? '' : r.state === 'new' || r.state === 'error' || r.state === 'setup-failed' ? 'new' : r.state === 'matches' || r.state === 'setup-ok' ? 'matches' : r.state === 'expected' ? 'expected' : 'ignored'

const requestOf = (s: Side) => (s.kind === 'request' && s.requestId ? s.requestId : null)

export interface ReportRun { running: boolean; error: string | null; setupFailed: { old: boolean; new: boolean }; durationMs: number | null; stopped: boolean }

/** Stage 2: one row per pair (setup first), with its state, a filter, and per-pair menus. */
export function CompareReport({ ws, comparison: c, plan, results, run, onRun, onStop, onOpen }: {
  ws: WorkspaceApi; comparison: Comparison; plan: PlannedPair[]; results: Map<string, PairResult> | null; run: ReportRun
  onRun: () => void; onStop: () => void; onOpen: (key: string) => void
}) {
  const [filter, setFilter] = useState<Filter>('all')
  const save = (next: Comparison) => ws.updateComparison(next)
  const setup = plan.filter((p) => p.setup)
  const pairs = plan.filter((p) => !p.setup)
  const res = (p: PlannedPair) => results?.get(p.key)
  const shown = pairs.filter((p) => {
    if (filter === 'all') return true
    const r = res(p)
    return !!r && (filter === 'matches' ? r.state === 'matches' : r.state === filter)
  })
  const done = pairs.map(res).filter((r): r is PairResult => !!r)
  const count = (s: PairResult['state']) => done.filter((r) => r.state === s).length

  const asSetup = async (p: PlannedPair, on: boolean) => {
    const id = requestOf(p.old) ?? requestOf(p.new)
    if (id) await save({ ...c, setup: on ? [...c.setup.filter((x) => x !== id), id] : c.setup.filter((x) => x !== id) })
  }
  const ownPair = async (p: PlannedPair) => {
    const pair: ExplicitPair = { id: uid(), old: p.old, new: { kind: 'request', requestId: '' } }
    // The pair's rules move with it, so what was accepted for this endpoint still counts.
    await save({ ...c, pairs: [...c.pairs, pair], rules: c.rules.map((r) => (r.pairKey === p.key ? { ...r, pairKey: pair.id } : r)) })
    onOpen(pair.id)
  }
  const menu = (p: PlannedPair) => (
    <details className="menu">
      <summary aria-label={`More for ${p.name}`}>⋯</summary>
      <div className="menuList right" role="menu">
        {p.setup
          ? <button type="button" role="menuitem" onClick={() => void asSetup(p, false)}>Compare it instead</button>
          : <>
            {!p.explicit && requestOf(p.old) && <button type="button" role="menuitem" onClick={() => void ownPair(p)}>Use a different request for the new side…</button>}
            {(requestOf(p.old) ?? requestOf(p.new)) && <button type="button" role="menuitem" onClick={() => void asSetup(p, true)}>Run as setup</button>}
          </>}
      </div>
    </details>
  )
  const row = (p: PlannedPair) => {
    const r = res(p)
    return (
      <tr key={p.key} className={tone(r)}>
        <td>{p.setup ? <span className="rowName">{p.name}</span> : <button type="button" className="rowName linkBtn" onClick={() => onOpen(p.key)}>{p.name}</button>}
          {p.explicit && <span className="compareTag">own pair</span>}</td>
        <td className="muted">{p.path}</td>
        <td><span className={`compareState pill ${tone(r)}`}>{stateText(r, run.running)}</span></td>
        <td className="compareActions">{menu(p)}</td>
      </tr>
    )
  }

  return (
    <div className="compareReport">
      <div className="compareBar">
        {run.running ? <button type="button" className="btn" onClick={onStop}>Stop</button>
          : <button type="button" className="btn primary" disabled={!plan.length} onClick={onRun}>{results ? 'Run again' : 'Run'}</button>}
        <label className="small">Show{' '}
          <select aria-label="Show" value={filter} onChange={(e) => setFilter(e.target.value as Filter)}>
            <option value="all">All pairs</option>
            <option value="new">New differences</option>
            <option value="expected">Expected only</option>
            <option value="matches">Matches</option>
            <option value="skipped">Skipped</option>
            <option value="error">Errors</option>
          </select>
        </label>
        {results && <span className="compareSummary" aria-label="Run summary">
          {pairs.length} pairs · {count('matches')} match · {count('expected')} expected only · {count('new')} with new differences · {count('skipped')} skipped · {count('error')} errors
          {run.durationMs !== null && ` · ${(run.durationMs / 1000).toFixed(1)} s`}{run.stopped && ' · stopped'}
        </span>}
      </div>
      {c.allowWrites && <p className="compareNotice small">{writesWarning(ws, c)}</p>}
      {run.error && <p className="compareNotice small" role="alert">{run.error}</p>}
      {(['old', 'new'] as const).filter((s) => run.setupFailed[s]).map((s) => (
        <p key={s} className="compareNotice small" role="alert">Setup failed on the {s} side, so its pairs were not sent. Open the setup request to see why.</p>
      ))}
      <table className="compareList small" aria-label="Pairs">
        {!!setup.length && <tbody aria-label="Setup">
          <tr><th colSpan={4}>Setup <span className="muted">runs first on each side, whatever its method; not compared</span></th></tr>
          {setup.map(row)}
        </tbody>}
        <tbody aria-label="Compared">
          {shown.map(row)}
          {!pairs.length && <tr><td colSpan={4} className="muted">No requests to compare. Pick a collection in the settings below, or use Compare with… on a request.</td></tr>}
        </tbody>
      </table>
    </div>
  )
}
