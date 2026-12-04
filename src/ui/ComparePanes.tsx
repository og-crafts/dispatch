import { useEffect, useMemo, useRef } from 'react'
import { formatPath, parsePath, type Json, type Segment } from '../core/jsonDiff'

/** One printed line of a payload and the path of the value it starts. */
export interface PaneLine { text: string; path: string }

const MAX_LINES = 20_000

/** Pretty-prints JSON two spaces deep and notes each line's path; text that isn't JSON is shown line by line. */
export function printLines(body: string): PaneLine[] {
  let v: Json
  try { v = JSON.parse(body) } catch { return body.split('\n').slice(0, MAX_LINES).map((text) => ({ text, path: '$body' })) }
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
  try { walk(v, [], '', '', '') } catch { return body.split('\n').slice(0, MAX_LINES).map((text) => ({ text, path: '$body' })) }
  return out
}

/** A path with key-matched items (`items[id=4]`) turned into the index that item has in this payload. */
export function resolvePath(body: string, path: string): string {
  if (!path.includes('=')) return path
  let cur: Json
  try { cur = JSON.parse(body) } catch { return path }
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

const under = (line: string, p: string) => line === p || line.startsWith(`${p}.`) || line.startsWith(`${p}[`) || p === '$'

function Pane({ label, body, marked, selected, tone }: { label: string; body: string; marked: string[]; selected: string | null; tone: 'del' | 'add' }) {
  const lines = useMemo(() => printLines(body), [body])
  const marks = useMemo(() => marked.map((p) => resolvePath(body, p)), [marked, body])
  const sel = selected ? resolvePath(body, selected) : null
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
      {lines.map((l, i) => {
        const hit = marks.some((m) => under(l.path, m))
        return <span key={i} className={`paneLine${hit ? ` ${tone}` : ''}${sel !== null && under(l.path, sel) ? ' sel' : ''}`} aria-current={i === first ? 'true' : undefined}>{l.text}{'\n'}</span>
      })}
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
