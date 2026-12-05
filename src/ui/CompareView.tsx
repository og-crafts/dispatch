import { useMemo, useRef, useState } from 'react'
import { acceptFrom, ignoreInstead, planPairs, secretHits, type Comparison, type ExplicitPair, type PlannedPair, type Side } from '../core/compare'
import { reclassifyPair, sendsWrite, type PairResult } from '../core/compareRun'
import { inList, type Classified, type Json } from '../core/jsonDiff'
import { uid } from '../core/types'
import { ComparePanes } from './ComparePanes'
import { CompareReport, type ReportRun } from './CompareReport'
import { CompareSettings, EnvSelect } from './CompareSettings'
import type { WorkspaceApi } from './useWorkspace'

const closeMenu = (e: React.MouseEvent) => { (e.currentTarget.closest('details') as HTMLDetailsElement | null)?.removeAttribute('open') }

const show = (v: Json | undefined): string => {
  if (v === undefined) return '—'
  const s = JSON.stringify(v)
  return s.length > 80 ? `${s.slice(0, 79)}…` : s
}

const KIND: Record<Classified['kind'], string> = { added: 'added', removed: 'removed', changed: 'changed', type: 'type changed', renamed: 'renamed', body: 'body differs' }

/** A side as a value for the picker's select. */
const sideValue = (s: Side) => s.kind === 'request' ? (s.requestId ? `request:${s.requestId}` : '') : s.kind === 'example' ? `example:${s.requestId}:${s.exampleId}` : s.kind === 'history' ? `history:${s.historyId}` : 'payload'

function SidePicker({ ws, label, side, onChange }: { ws: WorkspaceApi; label: string; side: Side; onChange: (s: Side) => void }) {
  const http = ws.requests.filter((r) => r.protocol === 'http' || r.protocol === 'browser')
  const withExamples = http.filter((r) => r.examples.length)
  const recent = ws.history.slice(0, 20)
  const pick = (v: string) => {
    const [kind, a, b] = v.split(':')
    if (kind === 'request') onChange({ kind: 'request', requestId: a })
    else if (kind === 'example') onChange({ kind: 'example', requestId: a, exampleId: b })
    else if (kind === 'history') onChange({ kind: 'history', historyId: a })
    else if (kind === 'payload') onChange({ kind: 'payload', status: 200, headers: [], body: side.kind === 'payload' ? side.body : '' })
  }
  return (
    <div className="compareSide">
      <select aria-label={label} value={sideValue(side)} onChange={(e) => pick(e.target.value)}>
        <option value="" disabled>Pick a request…</option>
        <optgroup label="Requests">{http.map((r) => <option key={r.id} value={`request:${r.id}`}>{r.method} {r.name}</option>)}</optgroup>
        {!!withExamples.length && <optgroup label="Saved examples">{withExamples.flatMap((r) => r.examples.map((x) => <option key={x.id} value={`example:${r.id}:${x.id}`}>{r.name}: {x.name}</option>))}</optgroup>}
        {!!recent.length && <optgroup label="History">{recent.map((h) => <option key={h.id} value={`history:${h.id}`}>{h.request.name} · {new Date(h.at).toLocaleTimeString()}</option>)}</optgroup>}
        <option value="payload">Paste JSON…</option>
      </select>
      {side.kind === 'payload' && <>
        <label className="small">Status <input type="number" className="compareStatusInput" value={side.status} aria-label={`${label}: status`} onChange={(e) => onChange({ ...side, status: Number(e.target.value) || 0 })} /></label>
        <textarea className="mono small" rows={5} aria-label={`${label}: reference JSON`} placeholder='{"id": 1}' value={side.body} onChange={(e) => onChange({ ...side, body: e.target.value })} />
      </>}
    </div>
  )
}

/** One pair: its two sides, the differences (new first, expected and ignored folded) and the payloads below. */
export function PairView({ ws, comparison: c, pair, onBack, initial, onResult }: { ws: WorkspaceApi; comparison: Comparison; pair: PlannedPair; onBack?: () => void; initial?: PairResult; onResult?: (r: PairResult) => void }) {
  const [result, setResult] = useState<PairResult | null>(initial ?? null)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sel, setSel] = useState(0)
  const [showQuiet, setShowQuiet] = useState(false)
  const table = useRef<HTMLTableElement>(null)
  const save = (next: Comparison) => ws.updateComparison(next)
  const editable = pair.explicit
  const setSide = (which: 'old' | 'new', s: Side) => {
    const pairs = c.pairs.map((p) => (p.id === pair.key ? { ...p, [which]: s } : p))
    void save({ ...c, pairs })
    setResult(null)
  }
  const run = async () => {
    setRunning(true); setError(null)
    try {
      const r = await ws.runComparisonNow(c, { only: [pair.key], allowWrites: c.allowWrites }, () => {})
      if (r.error) setError(r.error)
      const mine = r.pairs.find((p) => p.key === pair.key) ?? null
      setResult(mine); setSel(0)
      if (mine) onResult?.(mine)
    } finally { setRunning(false) }
  }

  // Classified again whenever the rules change, without sending again.
  const rows = useMemo(() => {
    if (!result?.old.payload || !result.new.payload) return []
    return reclassifyPair({ ...result, setup: false }, c.rules).differences // the diff is cached: only the rules re-run
  }, [result, c.rules])
  const marked = useMemo(() => ({
    old: rows.filter((d) => d.state === 'new' && d.kind !== 'added').map((d) => d.path),
    new: rows.filter((d) => d.state === 'new' && d.kind !== 'removed').map((d) => d.to ?? d.path),
  }), [rows])
  const fresh = rows.filter((d) => d.state === 'new')
  const quiet = rows.filter((d) => d.state !== 'new')
  const shown = showQuiet ? [...fresh, ...quiet] : fresh
  const at = Math.max(0, Math.min(sel, shown.length - 1)) // the list shrinks as rows are accepted
  const current = shown[at]
  const hits = secretHits(c).filter((h) => h.pairKey === pair.key || h.pairKey === null) // "…for all endpoints" too

  const accept = (d: Classified, everywhere = false, items = false) => void save({ ...c, rules: [...c.rules, acceptFrom(d, everywhere ? null : pair.key, items ? 'items' : undefined)] })
  const ignore = (d: Classified, everywhere = false) => void save({ ...c, rules: [...c.rules, { id: uid(), pairKey: everywhere ? null : pair.key, kind: 'ignore', path: d.path }] })
  const undo = (d: Classified) => void save({ ...c, rules: c.rules.filter((r) => r.id !== d.ruleId) })

  const onKey = (e: React.KeyboardEvent) => {
    if (!shown.length || (e.target as HTMLElement).closest('button, details, input, select, textarea')) return
    if (e.key === 'ArrowDown') { e.preventDefault(); setSel(Math.min(at + 1, shown.length - 1)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setSel(Math.max(at - 1, 0)) }
    else if (e.key === 'a' && current?.state === 'new') { e.preventDefault(); accept(current) }
    else if (e.key === 'i' && current?.state === 'new') { e.preventDefault(); ignore(current) }
    else if (e.key === 'Enter') {
      // Enter takes the keyboard to the selected row's own buttons (Accept, Undo, …).
      const btn = table.current?.querySelector<HTMLElement>('tr.sel button')
      if (btn) { e.preventDefault(); btn.focus() }
    }
  }

  const status = result?.old.payload && result.new.payload ? (result.old.payload.status === result.new.payload.status ? `Status ${result.old.payload.status} = ${result.new.payload.status}` : `Status ${result.old.payload.status} → ${result.new.payload.status}`) : null
  const sideText = (s: PairResult['old']) => s.skipped === 'writes' ? 'not sent: writes are off for this comparison' : s.skipped === 'missing' ? 'what it points at no longer exists' : s.skipped === 'setup-failed' ? 'not sent: setup failed on this side' : s.skipped === 'script' ? 'skipped by its pre-request script' : s.error
  const writeOff = !c.allowWrites && [pair.old, pair.new].some((s) => s.kind === 'request' && sendsWrite(ws.requests.find((r) => r.id === s.requestId)))
  const ready = [pair.old, pair.new].every((s) => s.kind !== 'request' || s.requestId)

  return (
    <div className="comparePair">
      {onBack && <button type="button" className="btn small ghost compareBack" onClick={onBack}>← Report</button>}
      <div className="compareBar">
        <div className="compareCol">
          <span className="compareTag">Old</span>
          {editable ? <SidePicker ws={ws} label="Old side" side={pair.old} onChange={(s) => setSide('old', s)} /> : <span className="rowName">{pair.name}</span>}
          <EnvSelect ws={ws} c={c} which="old" onChange={() => setResult(null)} />
        </div>
        <div className="compareCol">
          <span className="compareTag">New</span>
          {editable ? <SidePicker ws={ws} label="New side" side={pair.new} onChange={(s) => setSide('new', s)} /> : <span className="rowName">{pair.name}</span>}
          <EnvSelect ws={ws} c={c} which="new" onChange={() => setResult(null)} />
        </div>
        <button type="button" className="btn primary" disabled={running || !ready} onClick={() => void run()}>{running ? 'Comparing…' : 'Compare'}</button>
      </div>
      {writeOff && <p className="muted small">This pair sends a write (POST, PUT, PATCH or DELETE, or a browser login), so it’s skipped while writes are off for this comparison.</p>}
      {hits.map((h) => (
        <p key={`${h.where}:${h.path}`} className="compareNotice small" role="note">
          <code>{h.path}</code> looks like a secret and will be saved with this comparison (also in a linked workspace folder).{' '}
          <button type="button" className="btn small" onClick={() => void save(ignoreInstead(c, h))}>Ignore this path instead</button>
        </p>
      ))}
      {error && <p className="compareNotice small" role="alert">{error}</p>}
      {result && (result.old.skipped || result.new.skipped || result.old.error || result.new.error) && (
        <p className="compareNotice small" role="alert">
          {result.old.skipped || result.old.error ? <>Old: {sideText(result.old)}. </> : null}
          {result.new.skipped || result.new.error ? <>New: {sideText(result.new)}.</> : null}
        </p>
      )}
      {result?.old.payload && result.new.payload && <>
        <div className="compareSummary" aria-label="Summary">
          {status && <span className={`pill ${result.old.payload.status === result.new.payload.status ? '' : 'bad'}`}>{status}</span>}
          <span>{fresh.length} new · {quiet.filter((d) => d.state === 'expected').length} expected · {quiet.filter((d) => d.state === 'ignored').length} ignored</span>
          {result.truncated > 0 && <span className="muted small">and {result.truncated} more not listed</span>}
          {result.notes.map((n) => <span key={n} className="muted small">{n}</span>)}
        </div>
        {!rows.length ? <p className="muted small">No differences.</p> : (
          <table ref={table} className="compareList mono small" aria-label="Differences" tabIndex={0} onKeyDown={onKey}>
            <tbody>
              {shown.map((d, i) => (
                <tr key={`${d.state}:${d.path}:${d.to ?? ''}`} className={`${d.state}${i === at ? ' sel' : ''}`} aria-selected={i === at} onClick={() => setSel(i)}>
                  <td>{d.kind === 'renamed' ? `${d.path} → ${d.to}` : d.path}</td>
                  <td>{d.kind === 'added' ? '—' : d.kind === 'body' ? '' : show(d.old)}</td>
                  <td>{d.kind === 'removed' ? <i className="muted">missing</i> : d.kind === 'body' ? '' : show(d.new)}</td>
                  <td><span className={`pill ${d.state}`}>{d.state === 'new' ? KIND[d.kind] : `${KIND[d.kind]}, ${d.state}`}</span></td>
                  <td><div className="compareActions">
                    {d.state === 'new' ? <>
                      <button type="button" className="btn small ghost" title="Accept (a)" aria-keyshortcuts="a" onClick={(e) => { e.stopPropagation(); accept(d) }}>Accept</button>
                      <button type="button" className="btn small ghost" title="Ignore (i)" aria-keyshortcuts="i" onClick={(e) => { e.stopPropagation(); ignore(d) }}>Ignore</button>
                      <details className="menu">
                        <summary aria-label={`More for ${d.path}`}>⋯</summary>
                        <div className="menuList right" role="menu">
                          <button type="button" role="menuitem" onClick={(e) => { closeMenu(e); accept(d, true) }}>Accept for all endpoints</button>
                          <button type="button" role="menuitem" onClick={(e) => { closeMenu(e); ignore(d, true) }}>Ignore for all endpoints</button>
                          {inList(d.path) && <button type="button" role="menuitem" onClick={(e) => { closeMenu(e); accept(d, false, true) }}>Accept for every item</button>}
                        </div>
                      </details>
                    </> : d.ruleId && <button type="button" className="btn small ghost" onClick={(e) => { e.stopPropagation(); undo(d) }}>Undo</button>}
                  </div></td>
                </tr>
              ))}
              {!!quiet.length && !showQuiet && (
                <tr className="quiet"><td colSpan={5}>
                  {quiet.filter((d) => d.state === 'expected').length} expected · {quiet.filter((d) => d.state === 'ignored').length} ignored{' '}
                  <button type="button" className="btn small ghost" onClick={() => setShowQuiet(true)}>Show</button>
                </td></tr>
              )}
            </tbody>
          </table>
        )}
        <ComparePanes oldBody={result.old.payload.body} newBody={result.new.payload.body}
          oldMarked={marked.old} newMarked={marked.new}
          selected={{ old: current && current.kind !== 'added' ? current.path : null, new: current && current.kind !== 'removed' ? current.to ?? current.path : null }} />
      </>}
    </div>
  )
}

/** The comparison page: one pair, or (with a scope or several pairs) the report and a pair opened from it. */
export function CompareView({ ws, id, pair }: { ws: WorkspaceApi; id: string; pair?: string }) {
  const c = ws.allComparisons.find((x) => x.id === id)
  // The last run's results stay while pairs are opened and closed; rated again as rules change.
  const [results, setResults] = useState<Map<string, PairResult> | null>(null)
  const [run, setRun] = useState<ReportRun>({ running: false, error: null, setupFailed: { old: false, new: false }, durationMs: null, stopped: false })
  const stop = useRef<AbortController | null>(null)
  const rated = useMemo(() => (results && c ? new Map([...results].map(([k, r]) => [k, reclassifyPair(r, c.rules)])) : results), [results, c?.rules])
  if (!c) return <p className="muted pad">This comparison no longer exists.</p>
  const plan = planPairs(c, { collections: ws.allCollections, folders: ws.folders, requests: ws.requests })
  const report = !!c.scope || plan.length > 1
  const open = (pair && plan.find((p) => p.key === pair)) || (!report && plan.length === 1 ? plan[0] : undefined)
  const keep = (r: PairResult) => setResults((m) => new Map(m ?? []).set(r.key, r))
  const runAll = async () => {
    const ac = new AbortController(); stop.current = ac
    setResults(new Map()); setRun({ running: true, error: null, setupFailed: { old: false, new: false }, durationMs: null, stopped: false })
    try {
      const r = await ws.runComparisonNow(c, { allowWrites: c.allowWrites }, keep, ac.signal)
      setRun({ running: false, error: r.error, setupFailed: r.setupFailed, durationMs: r.durationMs, stopped: r.stopped === 'cancelled' })
    } catch (e) {
      setRun((x) => ({ ...x, running: false, error: e instanceof Error ? e.message : String(e) }))
    }
  }
  const toReport = () => ws.setView({ kind: 'compare', id: c.id })
  return (
    <section className="compareView" aria-label={`Comparison ${c.name}`}>
      <h2 className="compareTitle">{c.name}</h2>
      {open ? <PairView key={open.key} ws={ws} comparison={c} pair={open} initial={rated?.get(open.key)} onResult={keep} onBack={report ? toReport : undefined} />
        : report ? <CompareReport ws={ws} comparison={c} plan={plan} results={rated} run={run} onRun={() => void runAll()} onStop={() => stop.current?.abort()} onOpen={(key) => ws.setView({ kind: 'compare', id: c.id, pair: key })} />
          : <p className="muted small">Nothing to compare yet. Use “Compare with…” on a request, or pick a collection in the settings below.</p>}
      <CompareSettings key={c.id} ws={ws} c={c} plan={plan} envs={!open} />
    </section>
  )
}

/** A new comparison with this request on the old side, both sides on the active environment. */
export async function compareWith(ws: WorkspaceApi, requestId: string, name: string) {
  const env = ws.settings.activeEnvId && ws.environments.some((e) => e.id === ws.settings.activeEnvId) ? ws.settings.activeEnvId : null
  const p: ExplicitPair = { id: uid(), old: { kind: 'request', requestId }, new: { kind: 'request', requestId: '' } }
  const c = await ws.addComparison({ name: `${name} compared`, oldEnvId: env, newEnvId: env, pairs: [p] })
  ws.setView({ kind: 'compare', id: c.id })
  return c
}
