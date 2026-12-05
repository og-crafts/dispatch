/**
 * Structural diff of two responses for comparisons: JSON by path (key order and formatting never count), status and
 * headers on their own, other bodies by line. Rules (ignore, accepted differences) sort each difference into new,
 * expected or ignored.
 *
 * Paths: body paths are dotted from the root (`address.zip`, `roles[0]`, `items[id=42].name`, `["a.b"]` when a key
 * needs quoting, `$` for the root itself); `$status`; `$headers.<lowercase name>`; `$body` for a body that isn't JSON
 * on both sides. Patterns add `*` (one segment), `[*]` (any index or key-matched item) and `**` (any depth).
 */
import { diffLines, type DiffLine } from './diff'

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json }
export type JsonType = 'null' | 'boolean' | 'number' | 'string' | 'array' | 'object'
/** A key, an array index, or an array item matched by one of its fields (`items[id=42]`). */
export type Segment = string | number | { key: string; value: string }

export interface Payload { status: number; headers: [string, string][]; body: string }
export type DiffKind = 'added' | 'removed' | 'changed' | 'type' | 'renamed' | 'body'
export interface Difference { path: string; kind: DiffKind; old?: Json; new?: Json; to?: string; lines?: DiffLine[] }
export interface DiffResult { differences: Difference[]; truncated: number; notes: string[] }

export const MAX_DIFFERENCES = 1000
export const MAX_NOTES = 20

export type Accepted =
  | { change: 'removed' | 'added'; path: string }
  | { change: 'type'; path: string; from: JsonType; to: JsonType }
  | { change: 'renamed'; path: string; to: string }
  | { change: 'changed'; path: string; from: Json; to: Json }
  | { change: 'changed'; path: string; any: true }

export type Rule = { id: string; pairKey: string | null } & (
  | { kind: 'ignore'; path: string }
  | { kind: 'accept'; accept: Accepted }
  | { kind: 'arrayKey'; path: string; key: string })

export type DiffState = 'new' | 'expected' | 'ignored'
export interface Classified extends Difference { state: DiffState; ruleId?: string }

/** Headers that differ on every call by nature; a new comparison ignores them everywhere. */
export const DEFAULT_HEADER_IGNORES = ['date', 'age', 'expires', 'last-modified', 'etag', 'set-cookie', 'x-request-id', 'request-id',
  'x-correlation-id', 'cf-ray', 'server-timing', 'content-length', 'x-amzn-requestid', 'x-amz-cf-id'].map((h) => `$headers.${h}`)

export const typeOf = (v: Json | undefined): JsonType => v === null || v === undefined ? 'null' : Array.isArray(v) ? 'array' : typeof v as JsonType

// ---------- paths ----------

const PLAIN = /^[A-Za-z_][A-Za-z0-9_-]*$/
const NS = new Set(['$status', '$headers', '$body'])
const quote = (s: string) => JSON.stringify(s)

export function formatPath(segs: Segment[]): string {
  if (!segs.length) return '$'
  let out = ''
  for (const s of segs) {
    if (typeof s === 'number') out += `[${s}]`
    else if (typeof s === 'string') out += PLAIN.test(s) ? (out ? `.${s}` : s) : `[${quote(s)}]`
    else out += `[${PLAIN.test(s.key) ? s.key : quote(s.key)}=${/^[^\]"\\]+$/.test(s.value) ? s.value : quote(s.value)}]`
  }
  return out
}

type Tok =
  | { t: 'ns'; v: string } | { t: 'key'; v: string } | { t: 'idx'; v: number } | { t: 'item'; key: string; value: string }
  | { t: 'star' } | { t: 'anyItem' } | { t: 'globstar' }

/** Splits a path or pattern into tokens. `$` alone is the root (no tokens); `$status`, `$headers`, `$body` are keys.
 * Never throws: a path that can't be read (a rule from a hand-edited file) still gives tokens, and `bad` (when
 * given) is set so callers can refuse it. */
function tokens(p: string, bad?: { bad: boolean }): Tok[] {
  const out: Tok[] = []
  if (p === '$') return out
  const fail = () => { if (bad) bad.bad = true }
  if (!p) fail()
  let i = 0
  const readQuoted = (): string => {
    let j = i + 1
    while (j < p.length && p[j] !== '"') j += p[j] === '\\' ? 2 : 1
    const raw = p.slice(i, j + 1)
    i = j + 1
    if (j >= p.length) { fail(); return raw }
    try { return JSON.parse(raw) as string } catch { fail(); return raw }
  }
  const closeBracket = () => { if (p[i] !== ']') fail(); i++ }
  while (i < p.length) {
    const c = p[i]
    if (c === '.') { if (i === 0 || p[i + 1] === '.' || i === p.length - 1) fail(); i++; continue }
    if (c === '[') {
      i++
      if (p[i] === '"') {
        const k = readQuoted()
        if (p[i] === '=') { // ["my id"=4]: an item picked by a key that needs quotes
          i++
          let value: string
          if (p[i] === '"') value = readQuoted()
          else { const e = p.indexOf(']', i); value = p.slice(i, e < 0 ? p.length : e); i = e < 0 ? p.length : e }
          out.push({ t: 'item', key: k, value }); closeBracket(); continue
        }
        out.push({ t: 'key', v: k }); closeBracket(); continue
      }
      if (p[i] === '*' && p[i + 1] === ']') { out.push({ t: 'anyItem' }); i += 2; continue }
      const close = p.indexOf(']', i)
      if (close < 0) fail()
      const eq = p.indexOf('=', i)
      if (eq >= 0 && eq < (close < 0 ? p.length : close)) {
        const key = p.slice(i, eq)
        if (!key) fail()
        i = eq + 1
        let value: string
        if (p[i] === '"') value = readQuoted()
        else { const e = p.indexOf(']', i); value = p.slice(i, e < 0 ? p.length : e); i = e < 0 ? p.length : e }
        out.push({ t: 'item', key, value }); closeBracket()
        continue
      }
      const end = close < 0 ? p.length : close
      const n = p.slice(i, end)
      if (!/^\d+$/.test(n)) fail()
      out.push({ t: 'idx', v: Number(n) }); i = end + 1
      continue
    }
    let j = i
    while (j < p.length && p[j] !== '.' && p[j] !== '[') j++
    const word = p.slice(i, j)
    // `$status`, `$headers`, `$body` written bare at the start are the response's parts; a body field with that
    // name is always quoted (`["$status"]`), so the two never match each other.
    out.push(word === '**' ? { t: 'globstar' } : word === '*' ? { t: 'star' } : i === 0 && NS.has(word) ? { t: 'ns', v: word } : { t: 'key', v: word })
    i = j
  }
  return out
}

/** Whether a path or pattern can be read (rules typed by hand are checked with this before they are saved). */
export function isValidPath(p: string): boolean {
  const bad = { bad: false }
  tokens(p, bad)
  return !bad.bad
}

export function parsePath(p: string): Segment[] {
  return tokens(p).map((t) => t.t === 'idx' ? t.v : t.t === 'item' ? { key: t.key, value: t.value } : t.t === 'key' || t.t === 'ns' ? t.v : t.t === 'star' ? '*' : t.t === 'anyItem' ? '[*]' : '**')
}

/** A path written back from tokens (patterns too: `*`, `[*]`, `**`). */
function formatToks(ts: Tok[]): string {
  if (!ts.length) return '$'
  let out = ''
  for (const t of ts) {
    const dot = out ? '.' : ''
    if (t.t === 'ns') out += t.v
    else if (t.t === 'key') out += PLAIN.test(t.v) ? `${dot}${t.v}` : `[${quote(t.v)}]`
    else if (t.t === 'idx') out += `[${t.v}]`
    else if (t.t === 'item') out += formatPath([{ key: t.key, value: t.value }])
    else if (t.t === 'anyItem') out += '[*]'
    else out += `${dot}${t.t === 'star' ? '*' : '**'}`
  }
  return out
}

/** `items[3].x` / `items[id=4].x` -> `items[*].x`: the same place in every item. Quoted keys stay as they are. */
export const everyItem = (p: string): string => formatToks(tokens(p).map((t): Tok => (t.t === 'idx' || t.t === 'item' ? { t: 'anyItem' } : t)))

/** Whether a path goes through a list item. */
export const inList = (p: string): boolean => tokens(p).some((t) => t.t === 'idx' || t.t === 'item')

function tokEq(pat: Tok, x: Tok): boolean {
  if (pat.t === 'star') return true
  if (pat.t === 'anyItem') return x.t === 'idx' || x.t === 'item'
  if (pat.t !== x.t) return false
  if (pat.t === 'key' || pat.t === 'ns') return pat.v === (x as { v: string }).v
  if (pat.t === 'idx') return pat.v === (x as { v: number }).v
  if (pat.t === 'item') return pat.key === (x as { key: string }).key && pat.value === (x as { value: string }).value
  return false
}

/** Does `pattern` match `path` exactly (or a leading part of it, with `prefix`)? Iterative, so long paths are fine. */
function matchToks(pat: Tok[], path: Tok[], prefix: boolean): boolean {
  // Classic wildcard matching with backtracking on the last globstar.
  let pi = 0, xi = 0, starP = -1, starX = 0
  while (xi < path.length) {
    if (pi < pat.length && pat[pi].t === 'globstar') { starP = pi++; starX = xi; continue }
    if (pi < pat.length && tokEq(pat[pi], path[xi])) { pi++; xi++; continue }
    if (pi === pat.length && prefix) return true
    if (starP >= 0) { pi = starP + 1; xi = ++starX; continue }
    return false
  }
  while (pi < pat.length && pat[pi].t === 'globstar') pi++
  return pi === pat.length
}

export const matchPath = (pattern: string, path: string): boolean => matchToks(tokens(pattern), tokens(path), false)

const specificity = (pattern: string) => tokens(pattern).reduce((n, t) => n + (t.t === 'globstar' ? 0 : t.t === 'star' || t.t === 'anyItem' ? 1 : 2), 0)

// ---------- diff ----------

function parse(s: string): { ok: true; v: Json } | { ok: false } {
  const t = s.trim()
  if (!t) return { ok: false }
  try { return { ok: true, v: JSON.parse(t) } } catch { return { ok: false } }
}

function headerMap(h: [string, string][]): Map<string, string> {
  const m = new Map<string, string>()
  for (const [k, v] of h) { const n = k.toLowerCase(); m.set(n, m.has(n) ? `${m.get(n)}, ${v}` : v) }
  return m
}

/** Keys that match every item of both arrays, once each; null when they don't (then items compare by position). */
function keyed(a: Json[], b: Json[], key: string): [Map<string, Json>, Map<string, Json>] | null {
  const index = (xs: Json[]) => {
    const m = new Map<string, Json>()
    for (const x of xs) {
      if (!x || typeof x !== 'object' || Array.isArray(x)) return null
      const v = x[key]
      if (v === undefined || (v !== null && typeof v === 'object')) return null
      const s = String(v)
      if (m.has(s)) return null
      m.set(s, x)
    }
    return m
  }
  const ma = index(a), mb = index(b)
  return ma && mb ? [ma, mb] : null
}

export function diffPayloads(a: Payload, b: Payload, arrayKeys: Record<string, string> = {}): DiffResult {
  const res: DiffResult = { differences: [], truncated: 0, notes: [] }
  const add = (d: Difference) => { if (res.differences.length < MAX_DIFFERENCES) res.differences.push(d); else res.truncated++ }
  if (a.status !== b.status) add({ path: '$status', kind: 'changed', old: a.status, new: b.status })
  const ha = headerMap(a.headers), hb = headerMap(b.headers)
  for (const n of new Set([...ha.keys(), ...hb.keys()])) {
    const path = `$headers.${n}`
    if (!hb.has(n)) add({ path, kind: 'removed', old: ha.get(n)! })
    else if (!ha.has(n)) add({ path, kind: 'added', new: hb.get(n)! })
    else if (ha.get(n) !== hb.get(n)) add({ path, kind: 'changed', old: ha.get(n)!, new: hb.get(n)! })
  }
  const ja = parse(a.body), jb = parse(b.body)
  if (!ja.ok || !jb.ok) {
    if (a.body !== b.body) add({ path: '$body', kind: 'body', lines: diffLines(a.body, b.body) })
    return res
  }
  const keyRules = Object.entries(arrayKeys)
  let extraNotes = 0
  // Depth-first in document order, with an explicit stack.
  const stack: { x: Json; y: Json; segs: Segment[] }[] = [{ x: ja.v, y: jb.v, segs: [] }]
  while (stack.length) {
    const { x, y, segs } = stack.pop()!
    const tx = typeOf(x), ty = typeOf(y)
    const path = formatPath(segs)
    if (tx !== ty) { add({ path, kind: 'type', old: x, new: y }); continue }
    if (tx === 'object') {
      const ox = x as Record<string, Json>, oy = y as Record<string, Json>
      const next: typeof stack = []
      for (const k of Object.keys(ox)) {
        if (!(k in oy)) add({ path: formatPath([...segs, k]), kind: 'removed', old: ox[k] })
        else next.push({ x: ox[k], y: oy[k], segs: [...segs, k] })
      }
      for (const k of Object.keys(oy)) if (!(k in ox)) add({ path: formatPath([...segs, k]), kind: 'added', new: oy[k] })
      for (let i = next.length - 1; i >= 0; i--) stack.push(next[i])
    } else if (tx === 'array') {
      const ax = x as Json[], ay = y as Json[]
      const rule = keyRules.find(([pat]) => matchPath(pat, path))
      const byKey = rule ? keyed(ax, ay, rule[1]) : null
      if (rule && !byKey) { if (res.notes.length < MAX_NOTES) res.notes.push(`${path}: compared by position (the key “${rule[1]}” is missing or repeated)`); else extraNotes++ }
      const next: typeof stack = []
      if (byKey) {
        const [ma, mb] = byKey
        for (const [k, v] of ma) {
          const seg = { key: rule![1], value: k }
          if (!mb.has(k)) add({ path: formatPath([...segs, seg]), kind: 'removed', old: v })
          else next.push({ x: v, y: mb.get(k)!, segs: [...segs, seg] })
        }
        for (const [k, v] of mb) if (!ma.has(k)) add({ path: formatPath([...segs, { key: rule![1], value: k }]), kind: 'added', new: v })
      } else {
        const n = Math.min(ax.length, ay.length)
        for (let i = 0; i < n; i++) next.push({ x: ax[i], y: ay[i], segs: [...segs, i] })
        for (let i = n; i < ax.length; i++) add({ path: formatPath([...segs, i]), kind: 'removed', old: ax[i] })
        for (let i = n; i < ay.length; i++) add({ path: formatPath([...segs, i]), kind: 'added', new: ay[i] })
      }
      for (let i = next.length - 1; i >= 0; i--) stack.push(next[i])
    } else if (x !== y) add({ path, kind: 'changed', old: x, new: y })
  }
  if (extraNotes) res.notes.push(`and ${extraNotes} more list${extraNotes === 1 ? '' : 's'} compared by position`)
  return res
}

// ---------- rules ----------

/** Deep equality without recursion. */
export function deepEqual(a: Json | undefined, b: Json | undefined): boolean {
  const stack: [Json | undefined, Json | undefined][] = [[a, b]]
  while (stack.length) {
    const [x, y] = stack.pop()!
    if (x === y) continue
    const tx = typeOf(x)
    if (tx !== typeOf(y) || (tx !== 'array' && tx !== 'object')) return false
    if (tx === 'array') {
      const ax = x as Json[], ay = y as Json[]
      if (ax.length !== ay.length) return false
      for (let i = 0; i < ax.length; i++) stack.push([ax[i], ay[i]])
    } else {
      const ox = x as Record<string, Json>, oy = y as Record<string, Json>
      const kx = Object.keys(ox)
      if (kx.length !== Object.keys(oy).length) return false
      for (const k of kx) { if (!(k in oy)) return false; stack.push([ox[k], oy[k]]) }
    }
  }
  return true
}

/** The rules that apply to one pair: its own and those for every pair. */
export const rulesFor = (rules: Rule[], pairKey: string): Rule[] => rules.filter((r) => r.pairKey === null || r.pairKey === pairKey)

const rulePath = (r: Rule) => r.kind === 'accept' ? r.accept.path : r.path

function acceptHolds(a: Accepted, d: Difference): boolean {
  switch (a.change) {
    case 'removed': case 'added': return d.kind === a.change
    case 'renamed': return d.kind === 'renamed' && d.to === a.to && deepEqual(d.old, d.new)
    case 'type': {
      if (d.kind !== 'type' || typeOf(d.old) !== a.from || typeOf(d.new) !== a.to) return false
      const prim = (t: JsonType) => t !== 'array' && t !== 'object'
      return !prim(a.from) || !prim(a.to) || String(d.old) === String(d.new)
    }
    case 'changed':
      if ('any' in a) return d.kind === 'changed' || d.kind === 'type' || d.kind === 'body'
      return (d.kind === 'changed' || d.kind === 'type') && deepEqual(d.old, a.from) && deepEqual(d.new, a.to)
  }
}

/** Pairs removed/added differences into renames: those an accepted rename names, then unique equal values. */
function findRenames(ds: Difference[], accepts: Rule[]): Difference[] {
  const removed = ds.filter((d) => d.kind === 'removed'), added = ds.filter((d) => d.kind === 'added')
  if (!removed.length || !added.length) return ds
  const used = new Set<Difference>()
  const out: Difference[] = []
  const pair = (r: Difference, a: Difference) => { used.add(r); used.add(a); out.push({ path: r.path, kind: 'renamed', to: a.path, old: r.old, new: a.new }) }
  for (const rule of accepts) {
    if (rule.kind !== 'accept' || rule.accept.change !== 'renamed') continue
    const to = rule.accept.to
    const r = removed.find((d) => !used.has(d) && matchPath(rule.accept.path, d.path))
    const a = r && added.find((d) => !used.has(d) && d.path === to)
    if (r && a) pair(r, a)
  }
  if (removed.length * added.length <= 10_000) {
    const left = removed.filter((d) => !used.has(d)), right = added.filter((d) => !used.has(d))
    for (const r of left) {
      const cands = right.filter((a) => !used.has(a) && deepEqual(r.old, a.new))
      if (cands.length !== 1) continue
      if (left.filter((x) => !used.has(x) && deepEqual(x.old, cands[0].new)).length !== 1) continue
      pair(r, cands[0])
    }
  }
  return [...ds.filter((d) => !used.has(d)), ...out]
}

/** Sorts each difference into new, expected or ignored. The most specific matching rule decides. */
export function classify(r: DiffResult, _a: Payload, _b: Payload, rules: Rule[]): Classified[] {
  const usable = rules.filter((x) => x.kind !== 'arrayKey')
  const ds = findRenames(r.differences, usable)
  return ds.map((d) => {
    const pathToks = tokens(d.path)
    let best: { rule: Rule; score: number } | null = null
    for (const rule of usable) {
      const pt = tokens(rulePath(rule))
      const hit = rule.kind === 'ignore' ? matchToks(pt, pathToks, true) : matchToks(pt, pathToks, false)
      if (!hit) continue
      const score = specificity(rulePath(rule)) * 2 + (rule.kind === 'ignore' ? 1 : 0)
      if (!best || score > best.score) best = { rule, score }
    }
    if (!best) return { ...d, state: 'new' }
    const rule = best.rule
    if (rule.kind === 'ignore') return { ...d, state: 'ignored', ruleId: rule.id }
    return { ...d, state: rule.kind === 'accept' && acceptHolds(rule.accept, d) ? 'expected' : 'new', ruleId: rule.id }
  })
}
