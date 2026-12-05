import { useEffect, useMemo, useRef } from 'react'
import { formatPath, parsePath, type Json, type Segment } from '../core/jsonDiff'

/** One printed line of a payload and the path of the value it starts. */
export interface PaneLine { text: string; path: string }

const MAX_LINES = 20_000

const parse = (body: string): Json | undefined => { try { return JSON.parse(body) as Json } catch { return undefined } }

/** Pretty-prints JSON two spaces deep and notes each line's path; text that isn't JSON is shown line by line. */
/** The last line of a pane that holds more than it shows. */
const MORE: PaneLine = { text: '… only the first 20 000 lines are shown', path: '' }

export function printLines(body: string, parsed: Json | undefined = parse(body)): PaneLine[] {
  const plain = () => {
    const all = body.split('\n')
    const out = all.slice(0, MAX_LINES).map((text) => ({ text, path: '$body' }))
    return all.length > MAX_LINES ? [...out, MORE] : out
  }
  if (parsed === undefined) return plain()
  const v = parsed
  const out: PaneLine[] = []
  const walk = (x: Json, segs: Segment[], indent: string, prefix: string, comma: string) => {
    if (out.length > MAX_LINES) return
    const path = formatPath(segs)
    if (Array.isArray(x)) {
      if (!x.length) { out.push({ text: `${indent}${prefix}[]${comma}`, path }); return }
      out.push({ text: `${indent}${prefix}[`, path })
      x.forEach((y, i) => walk(y, [...segs, i], `${indent}  `, '', i < x.length - 1 ? ',' : ''))
      out.push({ text: `${indent}]${comma}`, path })
    } else if (x && typeof x === 'object') {
      const keys = Object.keys(x)
      if (!keys.length) { out.push({ text: `${indent}${prefix}{}${comma}`, path }); return }
      out.push({ text: `${indent}${prefix}{`, path })
      keys.forEach((k, i) => walk(x[k], [...segs, k], `${indent}  `, `${JSON.stringify(k)}: `, i < keys.length - 1 ? ',' : ''))
      out.push({ text: `${indent}}${comma}`, path })
    } else out.push({ text: `${indent}${prefix}${JSON.stringify(x)}${comma}`, path })
  }
  try { walk(v, [], '', '', '') } catch { return plain() }
  return out.length > MAX_LINES ? [...out.slice(0, MAX_LINES), MORE] : out
}

/** A path with key-matched items (`items[id=4]`) turned into the index that item has in this (parsed) payload. */
function resolveIn(root: Json | undefined, path: string): string {
  if (!path.includes('=') || root === undefined) return path
  let cur: Json = root
  const out: Segment[] = []
  for (const s of parsePath(path)) {
    if (typeof s === 'object') {
      const i = Array.isArray(cur) ? cur.findIndex((x) => x && typeof x === 'object' && !Array.isArray(x) && String(x[s.key]) === s.value) : -1
      if (i < 0) break
      out.push(i); cur = (cur as Json[])[i]
    } else {
      out.push(s)
      cur = cur && typeof cur === 'object' ? (cur as Record<string, Json>)[s as string] ?? null : null
    }
  }
  return formatPath(out)
}

/** A path with key-matched items (`items[id=4]`) turned into the index that item has in this payload. */
export const resolvePath = (body: string, path: string): string => resolveIn(parse(body), path)

/** A line's path and every path above it (`a.b[0]` → `a`, `a.b`, `a.b[0]`), outside quoted keys. */
function prefixes(path: string): string[] {
  const out: string[] = []
  let quoted = false
  for (let i = 1; i < path.length; i++) {
    const c = path[i]
    if (c === '"' && path[i - 1] !== '\\') quoted = !quoted
    else if (!quoted && (c === '.' || c === '[')) out.push(path.slice(0, i))
  }
  out.push(path)
  return out
}

const under = (line: string, p: string) => line === p || line.startsWith(`${p}.`) || line.startsWith(`${p}[`) || p === '$'

function Pane({ label, body, marked, selected, tone }: { label: string; body: string; marked: string[]; selected: string | null; tone: 'del' | 'add' }) {
  const root = useMemo(() => parse(body), [body])
  const lines = useMemo(() => printLines(body, root), [body, root])
  // Keyed on the content: a parent may pass new arrays with the same paths on every render.
  const markKey = marked.join('\n')
  const hits = useMemo(() => {
    const marks = new Set(marked.map((p) => resolveIn(root, p)))
    if (marks.has('$')) return lines.map(() => true)
    return lines.map((l) => prefixes(l.path).some((x) => marks.has(x)))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [markKey, root, lines])
  const sel = useMemo(() => (selected ? resolveIn(root, selected) : null), [selected, root])
  const first = sel === null ? -1 : lines.findIndex((l) => under(l.path, sel))
  const box = useRef<HTMLPreElement>(null)
  useEffect(() => {
    if (first < 0) return
    // Scrolls the pane only: scrollIntoView would also scroll the page and hide the title and Back.
    const pane = box.current, el = pane?.querySelector<HTMLElement>('[aria-current="true"]')
    if (pane && el) pane.scrollTop = Math.max(0, el.offsetTop - pane.clientHeight / 2)
  }, [first, sel])
  return (
    <pre ref={box} className="mono small comparePane" aria-label={label}>
      {lines.map((l, i) => (
        <span key={i} className={`paneLine${hits[i] ? ` ${tone}` : ''}${sel !== null && under(l.path, sel) ? ' sel' : ''}`} aria-current={i === first ? 'true' : undefined}>{l.text}{'\n'}</span>
      ))}
    </pre>
  )
}
/** The old and new payloads side by side; differing lines tinted, the selected difference scrolled into view. */
export function ComparePanes({ oldBody, newBody, oldMarked, newMarked, selected }: { oldBody: string; newBody: string; oldMarked: string[]; newMarked: string[]; selected: { old: string | null; new: string | null } }) {
  return (
    <div className="comparePanes">
      <Pane label="Old payload" body={oldBody} marked={oldMarked} selected={selected.old} tone="del" />
      <Pane label="New payload" body={newBody} marked={newMarked} selected={selected.new} tone="add" />
    </div>
  )
}
