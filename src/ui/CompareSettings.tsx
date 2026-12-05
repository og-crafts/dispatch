import { useState } from 'react'
import { ignoreInstead, orphanRules, scopeProblem, secretHits, type Comparison, type PlannedPair } from '../core/compare'
import { uid } from '../core/types'
import { isValidPath, type Rule } from '../core/jsonDiff'
import type { WorkspaceApi } from './useWorkspace'

const val = (v: unknown) => { const s = JSON.stringify(v); return s.length > 40 ? `${s.slice(0, 39)}…` : s }

/** A rule in words, for the rules list. */
export function ruleText(r: Rule): string {
  if (r.kind === 'ignore') return `Ignore ${r.path}`
  if (r.kind === 'arrayKey') return `Match items of ${r.path} by ${r.key}`
  const a = r.accept
  switch (a.change) {
    case 'removed': case 'added': return `Accept ${a.path} ${a.change}`
    case 'type': return `Accept ${a.path} as ${a.to} instead of ${a.from}`
    case 'renamed': return `Accept ${a.path} renamed to ${a.to}`
    case 'changed': return 'any' in a ? `Accept any value at ${a.path}` : `Accept ${a.path}: ${val(a.from)} → ${val(a.to)}`
  }
}

const envName = (ws: WorkspaceApi, id: string | null) => (id ? ws.allEnvironments.find((e) => e.id === id)?.name ?? 'a deleted environment' : 'No environment')

/** The line shown wherever writes are on: what they can do, and where. */
export function writesWarning(ws: WorkspaceApi, c: Comparison): string {
  const a = envName(ws, c.oldEnvId), b = envName(ws, c.newEnvId)
  return `POST, PUT, PATCH, DELETE and browser logins will create, change or delete data on ${a === b ? a : `${a} and on ${b}`}.`
}

/** One side's environment; an environment that's gone stays shown until another is picked. */
export function EnvSelect({ ws, c, which, onChange }: { ws: WorkspaceApi; c: Comparison; which: 'old' | 'new'; onChange?: () => void }) {
  const id = which === 'old' ? c.oldEnvId : c.newEnvId
  const gone = !!id && !ws.environments.some((e) => e.id === id)
  return (
    <select aria-label={`${which === 'old' ? 'Old' : 'New'} environment`} value={id ?? ''} onChange={(e) => { void ws.updateComparison({ ...c, [which === 'old' ? 'oldEnvId' : 'newEnvId']: e.target.value || null }); onChange?.() }}>
      <option value="">No environment</option>
      {gone && <option value={id!}>(deleted environment)</option>}
      {ws.environments.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
    </select>
  )
}

/** Name, environments, scope, writes and every rule; folded unless there is nothing to compare yet. */
export function CompareSettings({ ws, c, plan, envs }: { ws: WorkspaceApi; c: Comparison; plan: PlannedPair[]; envs: boolean }) {
  const [name, setName] = useState(c.name)
  const [list, setList] = useState({ path: '', key: '' })
  const [listError, setListError] = useState<string | null>(null)
  const hits = secretHits(c)
  const save = (next: Comparison) => void ws.updateComparison(next)
  const orphans = orphanRules(c, plan)
  const live = c.rules.filter((r) => !orphans.includes(r))
  const pairName = (key: string | null) => (key === null ? 'all pairs' : plan.find((p) => p.key === key)?.name ?? key)
  const folders = c.scope ? ws.folders.filter((f) => f.collectionId === c.scope!.collectionId) : []
  const drop = (ids: string[]) => save({ ...c, rules: c.rules.filter((r) => !ids.includes(r.id)) })
  return (
    <details className="compareSettings" open={!plan.length || undefined}>
      <summary>Settings</summary>
      <div className="compareSettingsBody">
        <label className="field">Name
          <input aria-label="Comparison name" value={name} onChange={(e) => setName(e.target.value)} onBlur={() => { const n = name.trim(); if (n && n !== c.name) save({ ...c, name: n }); else setName(c.name) }} />
        </label>
        {envs && <div className="compareEnvs">
          <label className="field">Old environment <EnvSelect ws={ws} c={c} which="old" /></label>
          <label className="field">New environment <EnvSelect ws={ws} c={c} which="new" /></label>
        </div>}
        <div className="compareEnvs">
          <label className="field">Requests to compare
            <select aria-label="Scope" value={c.scope?.collectionId ?? ''} onChange={(e) => save({ ...c, scope: e.target.value ? { collectionId: e.target.value, folderId: null } : null })}>
              <option value="">Only the pairs listed</option>
              {c.scope && !ws.allCollections.some((x) => x.id === c.scope!.collectionId) && <option value={c.scope.collectionId}>(deleted collection)</option>}
              {ws.collections.map((x) => <option key={x.id} value={x.id}>Every request in {x.name}</option>)}
            </select>
          </label>
          {c.scope && (!!folders.length || !!c.scope.folderId) && <label className="field">Folder
            <select aria-label="Folder" value={c.scope.folderId ?? ''} onChange={(e) => save({ ...c, scope: { collectionId: c.scope!.collectionId, folderId: e.target.value || null } })}>
              <option value="">Whole collection</option>
              {c.scope.folderId && !folders.some((f) => f.id === c.scope!.folderId) && <option value={c.scope.folderId}>(deleted folder)</option>}
              {folders.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
            </select>
          </label>}
        </div>
        {scopeProblem(c, { collections: ws.allCollections, folders: ws.folders }) && <p className="compareNotice small">{scopeProblem(c, { collections: ws.allCollections, folders: ws.folders })}</p>}
        <label className="check">
          <input type="checkbox" checked={c.allowWrites} onChange={(e) => save({ ...c, allowWrites: e.target.checked })} />
          Also run POST, PUT, PATCH, DELETE and browser logins
        </label>
        {c.allowWrites ? <p className="compareNotice small">{writesWarning(ws, c)}</p>
          : <p className="muted small">Off: pairs that would write are listed as skipped. Setup requests always run.</p>}
        <h3 className="small">Rules</h3>
        {live.length ? (
          <ul className="compareRules" aria-label="Rules">
            {live.map((r) => <li key={r.id}><span className="mono small grow">{ruleText(r)}</span><span className="muted small">{pairName(r.pairKey)}</span>
              <button type="button" className="btn small ghost" onClick={() => drop([r.id])}>Delete</button></li>)}
          </ul>
        ) : <p className="muted small">None yet. Accept or Ignore a difference to add one.</p>}
        <form className="compareEnvs" onSubmit={(e) => {
          e.preventDefault()
          const path = list.path.trim(), key = list.key.trim()
          if (!path || !key) return
          // A path that can't be read would match nothing (and once broke every run of the comparison).
          if (!isValidPath(path)) { setListError(`“${path}” can’t be read as a path. Use one like items, data.items or ["odd.key"].`); return }
          setListError(null)
          save({ ...c, rules: [...c.rules, { id: uid(), pairKey: null, kind: 'arrayKey', path, key }] }); setList({ path: '', key: '' })
        }}>
          <label className="field">List path <input aria-label="List path" placeholder="items" value={list.path} onChange={(e) => setList({ ...list, path: e.target.value })} /></label>
          <label className="field">Match items by <input aria-label="Match items by" placeholder="id" value={list.key} onChange={(e) => setList({ ...list, key: e.target.value })} /></label>
          <button type="submit" className="btn small" disabled={!list.path.trim() || !list.key.trim()}>Add</button>
          <span className="muted small grow">Lists are compared by position; a key matches items however they are ordered.</span>
        </form>
        {listError && <p className="compareNotice small" role="alert">{listError}</p>}
        {!!hits.length && <>
          <h3 className="small">Values that look like secrets</h3>
          <p className="muted small">They are saved with this comparison: in backups, exports and a linked workspace folder.</p>
          <ul className="compareRules" aria-label="Values that look like secrets">
            {hits.map((h) => <li key={`${h.where}:${h.pairKey}:${h.path}`}><span className="mono small grow">{h.path}</span>
              <span className="muted small">{h.where === 'accepted' ? 'accepted value' : 'reference response'} · {pairName(h.pairKey)}</span>
              <button type="button" className="btn small ghost" onClick={() => save(ignoreInstead(c, h))}>Ignore this path instead</button></li>)}
          </ul>
        </>}
        {!!orphans.length && <>
          <p className="muted small">These rules belong to pairs that are no longer in this comparison.{' '}
            {orphans.length > 1 && <button type="button" className="btn small ghost" onClick={() => drop(orphans.map((r) => r.id))}>Delete all</button>}</p>
          <ul className="compareRules" aria-label="Rules for pairs that are gone">
            {orphans.map((r) => <li key={r.id}><span className="mono small grow">{ruleText(r)}</span>
              <button type="button" className="btn small ghost" onClick={() => drop([r.id])}>Delete</button></li>)}
          </ul>
        </>}
      </div>
    </details>
  )
}
