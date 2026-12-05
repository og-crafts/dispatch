/**
 * Comparisons: a saved check that runs requests on an old and a new side (two environments, or explicit pairs) and
 * diffs the responses (`jsonDiff.ts`). This file is the model: pairing, rules and the secret check. Running is
 * `compareRun.ts`.
 */
import { DEFAULT_HEADER_IGNORES, everyItem, formatPath, isValidPath, parsePath, typeOf, type Accepted, type Classified, type Json, type Rule, type Segment } from './jsonDiff'
import { hideInText } from './mcpWorkspace'
import { collectItems } from './runner'
import { folderChain } from './runtime'
import { isSecretName } from './share'
import { uid, type Collection, type Folder, type RequestDef } from './types'

export type Side =
  | { kind: 'request'; requestId: string }
  | { kind: 'example'; requestId: string; exampleId: string }
  | { kind: 'history'; historyId: string }
  | { kind: 'payload'; status: number; headers: [string, string][]; body: string }

export interface ExplicitPair { id: string; old: Side; new: Side }

export interface Comparison {
  id: string
  name: string
  docs: string
  workspaceId?: string
  updatedAt: number
  oldEnvId: string | null
  newEnvId: string | null
  /** What a run covers besides the explicit pairs; null = only the explicit pairs. */
  scope: { collectionId: string; folderId: string | null } | null
  pairs: ExplicitPair[]
  rules: Rule[]
  /** Requests that run first on each side, any method, and aren't compared. */
  setup: string[]
  allowWrites: boolean
}

export function newComparison(name: string, init: Partial<Comparison> = {}): Comparison {
  return normalizeComparison({
    id: uid(), name, updatedAt: Date.now(),
    rules: DEFAULT_HEADER_IGNORES.map((path) => ({ id: uid(), pairKey: null, kind: 'ignore' as const, path })),
    ...init,
  })
}

/** Fills every field, so records saved by older versions (and imports) have the current shape. */
const str = (v: unknown): v is string => typeof v === 'string'
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** A side as stored, or null when it can't be used. */
function validSide(s: unknown): boolean {
  if (!obj(s)) return false
  switch (s.kind) {
    case 'request': return str(s.requestId)
    case 'example': return str(s.requestId) && str(s.exampleId)
    case 'history': return str(s.historyId)
    case 'payload': return typeof s.status === 'number' && Array.isArray(s.headers) && s.headers.every((h) => Array.isArray(h) && h.length === 2 && str(h[0]) && str(h[1])) && str(s.body)
    default: return false
  }
}

/** A rule that can be applied: right shape, and a path that can be read (files can be edited by hand). */
function validRule(r: unknown): r is Rule {
  if (!obj(r) || !str(r.id) || !(r.pairKey === null || str(r.pairKey))) return false
  if (r.kind === 'ignore') return str(r.path) && isValidPath(r.path)
  if (r.kind === 'arrayKey') return str(r.path) && isValidPath(r.path) && str(r.key) && !!r.key
  if (r.kind !== 'accept' || !obj(r.accept) || !str(r.accept.path) || !isValidPath(r.accept.path)) return false
  const a = r.accept
  switch (a.change) {
    case 'removed': case 'added': return true
    case 'type': return str(a.from) && str(a.to)
    case 'renamed': return str(a.to) && isValidPath(a.to)
    case 'changed': return a.any === true || ('from' in a && 'to' in a)
    default: return false
  }
}

export function normalizeComparison(c: Partial<Comparison> & { id: string }): Comparison {
  return {
    name: 'Comparison', docs: '', updatedAt: Date.now(), oldEnvId: null, newEnvId: null,
    ...c,
    pairs: Array.isArray(c.pairs) ? c.pairs.filter((p) => obj(p) && str(p.id) && validSide(p.old) && validSide(p.new)) : [],
    rules: Array.isArray(c.rules) ? c.rules.filter(validRule) : [],
    scope: obj(c.scope) && str(c.scope.collectionId) && (c.scope.folderId === null || c.scope.folderId === undefined || str(c.scope.folderId)) ? { collectionId: c.scope.collectionId, folderId: c.scope.folderId ?? null } : null,
    setup: Array.isArray(c.setup) ? c.setup.filter(str) : [], allowWrites: c.allowWrites === true,
  }
}

export const pairKeyOf = (requestId: string) => `req:${requestId}`

export interface PlannedPair { key: string; name: string; path: string; old: Side; new: Side; setup: boolean; explicit: boolean }

type World = { collections: Collection[]; folders: Folder[]; requests: RequestDef[] }

const requestOf = (s: Side) => (s.kind === 'request' || s.kind === 'example' ? s.requestId : null)

function pathOf(r: RequestDef | undefined, w: World): string {
  if (!r) return ''
  const col = w.collections.find((c) => c.id === r.collectionId)
  const folders = folderChain(w.folders, r.folderId).reverse().map((f) => f.name)
  return [col?.name ?? '', ...folders].filter(Boolean).join(' / ')
}

/** What a run does, in order: the scope's requests in collection order (an explicit pair takes the place of a request
 * it names), then the explicit pairs that aren't in the scope. */
export function planPairs(c: Comparison, w: World): PlannedPair[] {
  const byId = new Map(w.requests.map((r) => [r.id, r]))
  const setup = new Set(c.setup)
  const nameOf = (p: ExplicitPair) => {
    const id = requestOf(p.old) ?? requestOf(p.new)
    return (id && byId.get(id)?.name) || 'Reference'
  }
  const explicit = (p: ExplicitPair, path?: string): PlannedPair => {
    const id = requestOf(p.old) ?? requestOf(p.new)
    return { key: p.id, name: nameOf(p), path: path ?? pathOf(id ? byId.get(id) : undefined, w), old: p.old, new: p.new, setup: !!id && setup.has(id), explicit: true }
  }
  const out: PlannedPair[] = []
  const placed = new Set<string>()
  const col = c.scope && w.collections.find((x) => x.id === c.scope!.collectionId)
  // A folder that's gone runs nothing (not the whole collection); scopeProblem says so.
  if (col && !(c.scope!.folderId && !w.folders.some((f) => f.id === c.scope!.folderId))) {
    for (const it of collectItems(col, c.scope!.folderId, w.folders, w.requests)) {
      const id = it.request.id
      const p = c.pairs.find((x) => requestOf(x.old) === id || requestOf(x.new) === id)
      if (p) { if (!placed.has(p.id)) { placed.add(p.id); out.push(explicit(p, it.path)) } continue }
      const side: Side = { kind: 'request', requestId: id }
      out.push({ key: pairKeyOf(id), name: it.request.name, path: it.path, old: side, new: side, setup: setup.has(id), explicit: false })
    }
  }
  for (const p of c.pairs) if (!placed.has(p.id)) out.push(explicit(p))
  return out
}

/** Why the comparison's collection scope runs nothing: its collection or folder was deleted. */
export function scopeProblem(c: Comparison, w: Pick<World, 'collections' | 'folders'>): string | null {
  if (!c.scope) return null
  if (!w.collections.some((x) => x.id === c.scope!.collectionId)) return 'The collection this comparison runs was deleted. Pick another one in Settings.'
  if (c.scope.folderId && !w.folders.some((f) => f.id === c.scope!.folderId)) return 'The folder this comparison runs was deleted. Pick another one in Settings.'
  return null
}

/** Rules for pairs that are no longer part of the comparison (shown in its settings, never applied elsewhere). */
export function orphanRules(c: Comparison, plan: PlannedPair[]): Rule[] {
  const keys = new Set(plan.map((p) => p.key))
  return c.rules.filter((r) => r.pairKey !== null && !keys.has(r.pairKey))
}

// ---------- the secret check ----------

export interface SecretHit { where: 'payload' | 'accepted'; pairKey: string | null; path: string }

/** A value that looks like a secret: under a secret-sounding name, or a token/key pattern inside a string. */
export const looksSecret = (key: string | null, v: Json | undefined) => {
  if (key && isSecretName(key) && v !== null && v !== '' && typeof v !== 'object') return true
  if (typeof v !== 'string') return false
  return hideInText(v) !== v
}

const parseJson = (s: string): Json | undefined => { try { return JSON.parse(s) } catch { return undefined } }

function payloadHits(body: string, headers: [string, string][]): string[] {
  const out: string[] = []
  for (const [k, v] of headers) if (looksSecret(k, v)) out.push(`$headers.${k.toLowerCase()}`)
  const root = parseJson(body)
  if (root === undefined) { if (body && hideInText(body) !== body) out.push('$body'); return out }
  const stack: { v: Json; segs: Segment[]; key: string | null }[] = [{ v: root, segs: [], key: null }]
  while (stack.length) {
    const { v, segs, key } = stack.pop()!
    if (Array.isArray(v)) { for (let i = v.length - 1; i >= 0; i--) stack.push({ v: v[i], segs: [...segs, i], key }) }
    else if (v && typeof v === 'object') { const ks = Object.keys(v); for (let i = ks.length - 1; i >= 0; i--) stack.push({ v: v[ks[i]], segs: [...segs, ks[i]], key: ks[i] }) }
    else if (looksSecret(key, v)) out.push(formatPath(segs))
  }
  return out
}

/** Values the comparison stores (reference payloads, accepted values) that look like secrets. They are saved in
 * workspace folders as they are, so the person is told and can ignore that path instead. */
export function secretHits(c: Comparison): SecretHit[] {
  const out: SecretHit[] = []
  for (const p of c.pairs) for (const s of [p.old, p.new]) {
    if (s.kind === 'payload') for (const path of payloadHits(s.body, s.headers)) out.push({ where: 'payload', pairKey: p.id, path })
  }
  for (const r of c.rules) {
    if (r.kind !== 'accept' || r.accept.change !== 'changed' || 'any' in r.accept) continue
    const last = r.accept.path.split(/[.[\]"]+/).filter(Boolean).pop() ?? null
    if (looksSecret(last, r.accept.from) || looksSecret(last, r.accept.to)) out.push({ where: 'accepted', pairKey: r.pairKey, path: r.accept.path })
  }
  return out
}

function removeAt(root: Json, segs: Segment[]): Json {
  let cur: Json = root
  for (let i = 0; i < segs.length - 1; i++) {
    const s = segs[i]
    if (cur === null || typeof cur !== 'object') return root
    cur = typeof s === 'object' ? (cur as Json[]).find((x) => x && typeof x === 'object' && !Array.isArray(x) && String(x[s.key]) === s.value) ?? null
      : (cur as Record<string, Json>)[s as string] ?? null
  }
  const last = segs[segs.length - 1]
  if (Array.isArray(cur) && typeof last === 'number') cur.splice(last, 1)
  else if (cur && typeof cur === 'object' && !Array.isArray(cur) && typeof last === 'string') delete cur[last]
  return root
}

/** Takes the value out of the comparison and ignores its path instead. Returns a new comparison. */
export function ignoreInstead(c: Comparison, hit: SecretHit): Comparison {
  const next = structuredClone(c)
  if (hit.where === 'payload') {
    for (const p of next.pairs) if (p.id === hit.pairKey) for (const side of ['old', 'new'] as const) {
      const s = p[side]
      if (s.kind !== 'payload') continue
      if (hit.path.startsWith('$headers.')) s.headers = s.headers.filter(([k]) => `$headers.${k.toLowerCase()}` !== hit.path)
      else if (hit.path === '$body') s.body = ''
      else {
        const root = parseJson(s.body)
        if (root !== undefined) s.body = JSON.stringify(removeAt(root, parsePathSafe(hit.path)), null, 2)
      }
    }
  } else {
    next.rules = next.rules.filter((r) => !(r.kind === 'accept' && r.pairKey === hit.pairKey && r.accept.path === hit.path && r.accept.change === 'changed'))
  }
  next.rules.push({ id: uid(), pairKey: hit.pairKey, kind: 'ignore', path: hit.path })
  next.updatedAt = Date.now()
  return next
}

const parsePathSafe = (p: string) => { try { return parsePath(p) } catch { return [] } }

// ---------- accepting a row ----------

/** The rule that accepts this difference, for one pair (or every pair with null), optionally for every array item. */
export function acceptFrom(d: Classified, pairKey: string | null, widen?: 'items'): Rule {
  const path = widen === 'items' ? everyItem(d.path) : d.path
  let accept: Accepted
  switch (d.kind) {
    case 'added': case 'removed': accept = { change: d.kind, path }; break
    case 'type': accept = { change: 'type', path, from: typeOf(d.old), to: typeOf(d.new) }; break
    case 'renamed': accept = d.to ? { change: 'renamed', path, to: d.to } : { change: 'removed', path }; break // an empty target would be dropped on load
    case 'body': accept = { change: 'changed', path, any: true }; break
    default: accept = widen === 'items' ? { change: 'changed', path, any: true } : { change: 'changed', path, from: d.old ?? null, to: d.new ?? null }
  }
  return { id: uid(), pairKey, kind: 'accept', accept }
}

/** The same comparison with every id it refers to (requests, environments, collection, folder) passed through `f`;
 * used when an import gives everything fresh ids. Rules keep belonging to the same pairs. */
export function mapComparisonIds(c: Comparison, f: (id: string) => string): Comparison {
  const side = (s: Side): Side => (s.kind === 'request' || s.kind === 'example' ? { ...s, requestId: f(s.requestId) } : s)
  return {
    ...c,
    oldEnvId: c.oldEnvId && f(c.oldEnvId), newEnvId: c.newEnvId && f(c.newEnvId),
    scope: c.scope && { collectionId: f(c.scope.collectionId), folderId: c.scope.folderId && f(c.scope.folderId) },
    pairs: c.pairs.map((p) => ({ ...p, old: side(p.old), new: side(p.new) })),
    setup: c.setup.map(f),
    rules: c.rules.map((r) => (r.pairKey?.startsWith('req:') ? { ...r, pairKey: pairKeyOf(f(r.pairKey.slice(4))) } : r)),
  }
}
