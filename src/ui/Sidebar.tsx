import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { Collection, Folder, RequestDef } from '../core/types'
import { ASSISTANT_SPACE, bySort, spaceOf } from '../core/types'
import { INBOX } from '../core/mcpWorkspace'
import { statusTone, timeAgo } from '../core/format'
import type { WorkspaceApi } from './useWorkspace'
import { DND_TAB, type DragItem, carries, putItems, wantsCopy } from './dnd'
import { Icon, type IconName } from './Icons'
import { rowMenuItems, useContextMenu } from './ContextMenu'
import type { ShareTarget } from '../core/share'
import { InlineName } from './InlineName'
import { compareWith } from './CompareView'

type Tab = 'collections' | 'flows' | 'comparisons' | 'history' | 'environments'

export interface SidebarDialogs {
  ask: (title: string, initial?: string) => Promise<string | null>
  confirm: (msg: string) => Promise<boolean>
  /** Optional multi-line note ('' when empty, null when cancelled). */
  askNote?: (title: string, hint: string, label: string, ok?: string) => Promise<string | null>
  notify?: (msg: string) => void
  pickPlace: (title: string, current: { collectionId: string | null; folderId: string | null }) => Promise<{ collectionId: string | null; folderId: string | null } | null>
}

interface Props { ws: WorkspaceApi; dialogs: SidebarDialogs; onExportCollection: (c: Collection) => void; onExportPostman?: (c: Collection) => void; onShare?: (t: ShareTarget) => void }

type RenameKind = 'request' | 'folder' | 'collection' | 'flow' | 'comparison' | 'environment'

const SECTIONS: { id: Tab; label: string; icon: IconName }[] = [
  { id: 'collections', label: 'Collections', icon: 'collections' },
  { id: 'flows', label: 'Flows', icon: 'flows' },
  { id: 'comparisons', label: 'Comparisons', icon: 'compare' },
  { id: 'history', label: 'History', icon: 'history' },
  { id: 'environments', label: 'Environments', icon: 'environments' },
]

/** The panel next to the rail: resizable by dragging its edge (or with the arrow keys), remembered per device. */
const WIDTH_KEY = 'dispatch.sideWidth'
const MIN_W = 200, MAX_W = 640, DEFAULT_W = 300
const clampW = (n: number) => Math.min(MAX_W, Math.max(MIN_W, Math.round(n)))
function savedWidth(): number {
  try { const n = Number(localStorage.getItem(WIDTH_KEY)); return n ? clampW(n) : DEFAULT_W } catch { return DEFAULT_W }
}
function keepWidth(n: number) { try { localStorage.setItem(WIDTH_KEY, String(n)) } catch { /* private window: not remembered */ } }

// The space keeps "GET Items" two words for screen readers; a flex row doesn't show it.
const Method = ({ m }: { m: string }) => <><span className={`mtag m-${m}`}>{m === 'DELETE' ? 'DEL' : m === 'OPTIONS' ? 'OPT' : m}</span>{' '}</>
const byName = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name)

/** A ⋯ menu; each item closes it before running. */
function Menu({ label, items }: { label: string; items: [string, () => void, ('danger' | undefined)?][] }) {
  return (
    <details className="menu">
      <summary aria-label={label}>⋯</summary>
      <div className="menuList" role="menu">
        {items.map(([text, run, tone]) => (
          <button key={text} type="button" role="menuitem" className={tone ?? ''} onClick={(e) => { (e.currentTarget.closest('details') as HTMLDetailsElement).open = false; run() }}>{text}</button>
        ))}
      </div>
    </details>
  )
}

export function Sidebar({ ws, dialogs, onExportCollection, onExportPostman, onShare }: Props) {
  const { ask, confirm, pickPlace } = dialogs
  const ctx = useContextMenu()
  /** Right-click on a row opens that row's ⋯ menu at the pointer. */
  const rowMenu = (e: React.MouseEvent) => {
    const m = rowMenuItems(e.target)
    if (m) ctx.open(e, m.items, m.label)
  }
  const [tab, setTab] = useState<Tab>('collections')
  const [collapsed, setCollapsed] = useState(false)
  const [width, setWidth] = useState(savedWidth)
  const resizing = useRef<{ x: number; w: number } | null>(null)
  /** Picks a section; picking the open one again folds the panel away (the rail stays). */
  const pickSection = (t: Tab) => { if (t === tab && !collapsed) setCollapsed(true); else { setTab(t); setCollapsed(false) } }
  const setW = (n: number) => { const w = clampW(n); setWidth(w); keepWidth(w) }
  const [filter, setFilter] = useState('')
  const [closed, setClosed] = useState<Set<string>>(new Set())
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [drag, setDrag] = useState<{ kind: 'request' | 'folder'; id: string } | null>(null)
  const [dropAt, setDropAt] = useState<string | null>(null)
  const filterRef = useRef<HTMLInputElement>(null)
  const f = filter.trim().toLowerCase()
  /** Search looks at names, URLs, methods, bodies, headers and docs. */
  const match = (r: RequestDef) => !f || [r.name, r.url, r.method, r.body.text, r.docs, ...r.headers.flatMap((h) => [h.key, h.value]), ...r.body.fields.map((x) => x.key)]
    .some((t) => t?.toLowerCase().includes(f))
  // Ctrl+K jumps to search.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setTab('collections'); setCollapsed(false); requestAnimationFrame(() => filterRef.current?.focus()) } }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  const [renaming, setRenaming] = useState<{ kind: RenameKind; id: string } | null>(null)
  /** The row to focus again after a rename that ended from the keyboard. */
  const refocus = useRef<string | null>(null)
  const aside = useRef<HTMLElement>(null)
  useEffect(() => {
    if (renaming || !refocus.current) return
    const id = refocus.current; refocus.current = null
    aside.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`)?.focus()
  }, [renaming])
  const isRenaming = (kind: RenameKind, id: string) => renaming?.kind === kind && renaming.id === id
  /** A row's name button: double-click or F2 renames in place. */
  const rowProps = (kind: RenameKind, id: string) => ({
    'data-row': id,
    onDoubleClick: (e: React.MouseEvent) => { if (!e.ctrlKey && !e.metaKey) setRenaming({ kind, id }) },
    onKeyDown: (e: React.KeyboardEvent) => { if (e.key === 'F2') { e.preventDefault(); setRenaming({ kind, id }) } },
  })
  const nameField = (id: string, name: string, save: (name: string) => Promise<unknown>) => {
    const end = (byKey: boolean) => { if (byKey) refocus.current = id; setRenaming(null) }
    return <InlineName value={name} label={`Rename ${name}`} onCancel={end} onSave={(n, byKey) => { end(byKey); void save(n) }} />
  }
  const toggleSelect = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n })
  /** What's being dragged: the selection when the dragged request is part of it. */
  const draggedFrom = (d: DragItem | null): DragItem[] => !d ? [] : d.kind === 'request' && selected.has(d.id) ? [...selected].map((id) => ({ kind: 'request' as const, id })) : [d]
  const dragged = () => draggedFrom(drag)
  const startDrag = (e: React.DragEvent, d: DragItem, label: string) => {
    e.dataTransfer.effectAllowed = 'copyMove'
    e.dataTransfer.setData('text/plain', label)
    putItems(e.dataTransfer, draggedFrom(d)) // for the flow canvas and the runner
    setDrag(d)
  }
  const [copying, setCopying] = useState(false)
  const drop = async (e: React.DragEvent, parent: { collectionId: string; folderId: string | null }, beforeId: string | null) => {
    const tabId = carries(e.dataTransfer, DND_TAB) ? e.dataTransfer.getData(DND_TAB) : ''
    const items = dragged()
    const copy = wantsCopy(e)
    setDrag(null); setDropAt(null); setCopying(false)
    if (tabId) { await ws.saveTabTo(tabId, parent, beforeId); return }
    if (!items.length) return
    if (copy) { if (await ws.copyItems(items, parent, beforeId)) setSelected(new Set()); return }
    if (beforeId && items.some((i) => i.id === beforeId)) return
    if (!(await ws.placeItems(items, parent, beforeId))) return
    setSelected(new Set())
  }
  const dropProps = (key: string, parent: { collectionId: string; folderId: string | null }, beforeId: string | null) => ({
    onDragOver: (e: React.DragEvent) => {
      const tab = carries(e.dataTransfer, DND_TAB)
      if (!drag && !tab) return
      e.preventDefault(); e.stopPropagation()
      const copy = !tab && wantsCopy(e)
      e.dataTransfer.dropEffect = copy ? 'copy' : 'move'
      setDropAt(key); setCopying(copy)
    },
    onDragLeave: () => setDropAt((d) => (d === key ? null : d)),
    onDrop: (e: React.DragEvent) => { e.preventDefault(); e.stopPropagation(); void drop(e, parent, beforeId) },
  })
  /** Move up / Move down: one place among the folders and requests next to it (the keyboard way to reorder). */
  const siblingsOf = (collectionId: string, parent: string | null) => [
    ...ws.folders.filter((x) => x.collectionId === collectionId && x.parentId === parent).map((x) => ({ id: x.id, sort: x.sort, name: x.name })),
    ...ws.requests.filter((r) => r.collectionId === collectionId && (r.folderId ?? null) === parent).map((r) => ({ id: r.id, sort: r.sort, name: r.name })),
  ].sort(bySort)
  const moveBy = (kind: 'request' | 'folder', id: string, collectionId: string, parent: string | null, delta: -1 | 1) => {
    const sib = siblingsOf(collectionId, parent)
    const i = sib.findIndex((x) => x.id === id)
    if (i < 0 || i + delta < 0 || i + delta >= sib.length) return
    const before = delta < 0 ? sib[i - 1].id : sib[i + 2]?.id ?? null
    void ws.placeItems([{ kind, id }], { collectionId, folderId: parent }, before)
  }
  const position = (collectionId: string, parent: string | null, id: string) => {
    const sib = siblingsOf(collectionId, parent)
    const i = sib.findIndex((x) => x.id === id)
    return { first: i <= 0, last: i === sib.length - 1 }
  }
  const moveItems = (kind: 'request' | 'folder', id: string, collectionId: string, parent: string | null): [string, () => void][] => {
    const p = position(collectionId, parent, id)
    return [
      ...(p.first ? [] : [['Move up', () => moveBy(kind, id, collectionId, parent, -1)] as [string, () => void]]),
      ...(p.last ? [] : [['Move down', () => moveBy(kind, id, collectionId, parent, 1)] as [string, () => void]]),
    ]
  }
  const toggle = (id: string) => setClosed((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n })
  const openTabIds = new Set(ws.tabs.map((t) => t.draft.id))
  /** "Hand to AI assistant": desktop with the assistant's workspace on, for the user's own HTTP requests. */
  const canHand = (r: RequestDef) => ws.settings.mcpHostWorkspace && r.protocol === 'http' && !!r.collectionId
    && ws.allCollections.some((c) => c.id === r.collectionId && spaceOf(c) !== ASSISTANT_SPACE.id)
  const handOver = async (r: RequestDef) => {
    const note = dialogs.askNote
      ? await dialogs.askNote(`Hand “${r.name}” to the AI assistant`, `A copy goes to the “${INBOX}” collection in the ${ASSISTANT_SPACE.name} workspace, with the auth it uses. Your request stays as it is. The assistant reviews the copy, fixes it up and files it in its workspace${ws.spaces.find((x) => x.id === ws.activeSpaceId)?.aiEdit ? ' (or this one)' : ''}.`, 'What should it do? (optional)', 'Hand over')
      : ''
    if (note === null) return
    await ws.handToAssistant(r, note)
    dialogs.notify?.(`Handed “${r.name}” to the AI assistant (${ASSISTANT_SPACE.name} → ${INBOX}). Ask it to review its inbox.`)
  }

  const reqRow = (r: RequestDef) => (
    <li key={r.id} className={`row ${ws.draft.id === r.id && ws.view.kind === 'request' ? 'on' : ''} ${selected.has(r.id) ? 'selected' : ''} ${dropAt === `before:${r.id}` ? 'dropBefore' : ''}`}
      draggable={!!r.collectionId && !isRenaming('request', r.id)} onDragStart={(e) => startDrag(e, { kind: 'request', id: r.id }, r.name)} onDragEnd={() => { setDrag(null); setDropAt(null); setCopying(false) }}
      {...(r.collectionId ? dropProps(`before:${r.id}`, { collectionId: r.collectionId, folderId: r.folderId }, r.id) : {})}>
      {isRenaming('request', r.id) ? nameField(r.id, r.name, (name) => ws.renameRequest(r, name)) : <button type="button" {...rowProps('request', r.id)} className="rowMain" title={`${r.name}\n${r.url}`} aria-pressed={selected.has(r.id) || undefined}
        onClick={(e) => { if (e.ctrlKey || e.metaKey) toggleSelect(r.id); else { setSelected(new Set()); ws.openRequest(r) } }}>
        {r.protocol === 'http' ? <Method m={r.method} /> : <span className="mtag m-proto">{({ ws: 'WS', mqtt: 'MQTT', grpc: 'gRPC', sse: 'SSE', socketio: 'SIO', mcp: 'MCP', browser: 'WEB' } as Record<string, string>)[r.protocol]}</span>}<span className="rowName">{r.name}</span>
        {r.handoff && <span className="pill handoff" title={`Handed to the AI assistant${r.handoff.note ? `: ${r.handoff.note}` : ''}`}>to review</span>}
        {openTabIds.has(r.id) && ws.draft.id !== r.id && <span className="openDot" aria-label="open in a tab" />}
      </button>}
      <Menu label={`More for ${r.name}`} items={[
        ['Rename', () => setRenaming({ kind: 'request', id: r.id })],
        ['Duplicate', async () => ws.openRequest(await ws.duplicateRequest(r))],
        ['Move to…', async () => { const to = await pickPlace(`Move “${r.name}”`, r); if (to) await ws.moveRequest(r, to.collectionId, to.folderId) }],
        ...(r.collectionId ? moveItems('request', r.id, r.collectionId, r.folderId ?? null) : []),
        ['Load test…', () => ws.setView({ kind: 'load', requestId: r.id })],
        ...(r.protocol === 'http' || r.protocol === 'browser' ? [['Compare with…', () => void compareWith(ws, r.id, r.name)] as [string, () => void]] : []),
        ...(canHand(r) ? [['Hand to AI assistant…', () => void handOver(r)] as [string, () => void]] : []),
        ...(onShare && r.protocol === 'http' ? [['Share as HTML…', () => onShare({ kind: 'request', requestId: r.id })] as [string, () => void]] : []),
        ['Select', () => toggleSelect(r.id)],
        ['Delete', async () => { if (await confirm(`Delete “${r.name}”?`)) await ws.removeRequest(r.id) }, 'danger'],
      ]} />
    </li>
  )

  /** Requests and subfolders under a collection (folderId null) or a folder. Returns null when the filter hides everything. */
  const children = (c: Collection, parent: string | null): ReactElement[] => {
    const subs = ws.folders.filter((x) => x.collectionId === c.id && x.parentId === parent)
      .map((sub) => ({ sort: sub.sort, name: sub.name, node: () => folderNode(c, sub) }))
    const reqs = ws.requests.filter((r) => r.collectionId === c.id && (r.folderId ?? null) === parent && match(r))
      .map((r) => ({ sort: r.sort, name: r.name, node: () => reqRow(r) }))
    return [...subs, ...reqs].sort(bySort).map((x) => x.node()).filter((x): x is ReactElement => x !== null)
  }

  const folderNode = (c: Collection, fo: Folder): ReactElement | null => {
    const kids = children(c, fo.id)
    if (f && !kids.length && !fo.name.toLowerCase().includes(f)) return null
    const open = !closed.has(fo.id) || !!f
    return (
      <li key={fo.id} className={`folder ${dropAt === `before:${fo.id}` ? 'dropBefore' : ''}`} {...dropProps(`before:${fo.id}`, { collectionId: c.id, folderId: fo.parentId }, fo.id)}>
        <div className={`row ${ws.view.kind === 'folder' && ws.view.id === fo.id ? 'on' : ''} ${dropAt === `into:${fo.id}` ? 'dropInto' : ''}`}
          draggable={!isRenaming('folder', fo.id)} onDragStart={(e) => { e.stopPropagation(); startDrag(e, { kind: 'folder', id: fo.id }, fo.name) }} onDragEnd={() => { setDrag(null); setDropAt(null); setCopying(false) }}
          {...dropProps(`into:${fo.id}`, { collectionId: c.id, folderId: fo.id }, null)}>
          <button type="button" className="caret" aria-expanded={open} aria-label={`${open ? 'Collapse' : 'Expand'} ${fo.name}`} onClick={() => toggle(fo.id)}>{open ? '▾' : '▸'}</button>
          {isRenaming('folder', fo.id) ? nameField(fo.id, fo.name, (name) => ws.updateFolder({ ...fo, name })) : <button type="button" {...rowProps('folder', fo.id)} className="rowMain folderName" title={fo.name} onClick={() => ws.setView({ kind: 'folder', id: fo.id })}><span className="folderIcon" aria-hidden>▤</span><span className="rowName">{fo.name}</span></button>}
          <Menu label={`More for ${fo.name}`} items={[
            ['New request', () => ws.startNew(c.id, fo.id)],
            ['New subfolder', async () => { const n = await ask('New folder'); if (n) await ws.addFolder(c.id, n, fo.id) }],
            ['Run folder…', () => ws.setView({ kind: 'runner', collectionId: c.id, folderId: fo.id })],
            ...(onShare ? [['Share as HTML…', () => onShare({ kind: 'folder', folderId: fo.id })] as [string, () => void]] : []),
            ...moveItems('folder', fo.id, c.id, fo.parentId),
            ['Sort by name', () => void ws.sortByName(c.id, fo.id)],
            ['Rename', () => setRenaming({ kind: 'folder', id: fo.id })],
            ['Delete', async () => { if (await confirm(`Delete folder “${fo.name}” and everything in it?`)) await ws.removeFolder(fo.id) }, 'danger'],
          ]} />
        </div>
        {open && <ul>{kids}{!kids.length && <li className="muted small pad">Empty folder.</li>}</ul>}
      </li>
    )
  }

  const loose = ws.requests.filter((r) => !r.collectionId && match(r)).sort(byName)

  return (
    <aside ref={aside} className={`side ${collapsed ? 'collapsed' : ''}`} aria-label="Library" style={{ ['--side-w' as string]: `${width}px` }} onContextMenu={rowMenu}>
      <nav className="rail" aria-label="Sections">
        <button type="button" className={`railBtn ${ws.view.kind === 'home' ? 'on' : ''}`} aria-current={ws.view.kind === 'home' ? 'page' : undefined} onClick={() => ws.setView({ kind: 'home' })}>
          <Icon name="home" /><span>Home</span>
        </button>
        <div className="railGroup" role="tablist" aria-orientation="vertical" aria-label="Library sections">
          {SECTIONS.map((x) => (
            <button key={x.id} type="button" role="tab" aria-selected={tab === x.id && !collapsed} className={`railBtn ${tab === x.id && !collapsed ? 'on' : ''}`}
              title={tab === x.id && !collapsed ? `Hide ${x.label}` : x.label} onClick={() => pickSection(x.id)}>
              <Icon name={x.icon} /><span>{x.label}</span>
            </button>
          ))}
        </div>
        <span className="railSep" aria-hidden="true" />
        <button type="button" className={`railBtn ${ws.view.kind === 'runner' ? 'on' : ''}`} onClick={() => ws.setView({ kind: 'runner', collectionId: null, folderId: null })}><Icon name="runner" /><span>Runner</span></button>
        <button type="button" className={`railBtn ${ws.view.kind === 'load' ? 'on' : ''}`} onClick={() => ws.setView({ kind: 'load', requestId: null })}><Icon name="load" /><span>Load test</span></button>
        <button type="button" className={`railBtn ${ws.view.kind === 'schedules' ? 'on' : ''}`} onClick={() => ws.setView({ kind: 'schedules' })}><Icon name="schedules" /><span>Schedules</span></button>
        <span className="grow" />
        <button type="button" className={`railBtn ${ws.view.kind === 'spaces' ? 'on' : ''}`} onClick={() => ws.setView({ kind: 'spaces' })}><Icon name="spaces" /><span>Workspaces</span></button>
        <button type="button" className={`railBtn ${ws.view.kind === 'settings' ? 'on' : ''}`} onClick={() => ws.setView({ kind: 'settings' })}><Icon name="settings" /><span>Settings</span></button>
      </nav>
      {!collapsed && <div className="sidePanel">
      <div className="sideHead">
        <h2>{SECTIONS.find((x) => x.id === tab)!.label}</h2>
        <button type="button" className="icon" aria-label="Hide the sidebar" title="Hide the sidebar" onClick={() => setCollapsed(true)}><Icon name="panel" size={16} /></button>
      </div>

      {tab === 'collections' && <>
        <div className="sideTools">
          <label className="search"><Icon name="search" size={15} /><input ref={filterRef} type="search" placeholder="Search  Ctrl K" aria-label="Filter requests" value={filter} onChange={(e) => setFilter(e.target.value)} /></label>
          <button type="button" className="btn small" onClick={async () => { const n = await ask('New collection'); if (n) await ws.addCollection(n) }}>+ Collection</button>
        </div>
        {selected.size > 0 && (
          <div className="selBar" role="toolbar" aria-label="Selected requests">
            <span className="small"><b>{selected.size}</b> selected</span>
            <button type="button" className="btn small" onClick={async () => {
              const to = await pickPlace(`Move ${selected.size} request${selected.size > 1 ? 's' : ''}`, { collectionId: null, folderId: null })
              if (to?.collectionId && await ws.placeItems([...selected].map((id) => ({ kind: 'request' as const, id })), { collectionId: to.collectionId, folderId: to.folderId })) setSelected(new Set())
            }}>Move…</button>
            <button type="button" className="btn small danger" onClick={async () => {
              if (await confirm(`Delete ${selected.size} request${selected.size > 1 ? 's' : ''}? You can undo this right after.`)) { await ws.removeRequests([...selected]); setSelected(new Set()) }
            }}>Delete</button>
            <button type="button" className="icon" aria-label="Clear selection" onClick={() => setSelected(new Set())}>×</button>
          </div>
        )}
        {drag && <p className="muted small pad" role="status">{copying ? 'Drop to copy here.' : 'Drop to move. Hold Ctrl (Alt on Mac) to copy.'}</p>}
        <ul className={`tree ${copying ? 'copying' : ''}`}>
          {ws.collections.map((c) => {
            const kids = children(c, null)
            if (f && !kids.length && !c.name.toLowerCase().includes(f)) return null
            const open = !closed.has(c.id) || !!f
            return (
              <li key={c.id} className="folder">
                <div className={`row ${ws.view.kind === 'collection' && ws.view.id === c.id ? 'on' : ''} ${dropAt === `into:${c.id}` ? 'dropInto' : ''}`} {...dropProps(`into:${c.id}`, { collectionId: c.id, folderId: null }, null)}>
                  <button type="button" className="caret" aria-expanded={open} aria-label={`${open ? 'Collapse' : 'Expand'} ${c.name}`} onClick={() => toggle(c.id)}>{open ? '▾' : '▸'}</button>
                  {isRenaming('collection', c.id) ? nameField(c.id, c.name, (name) => ws.updateCollection({ ...c, name })) : <button type="button" {...rowProps('collection', c.id)} className="rowMain folderName" title={c.name} onClick={() => ws.setView({ kind: 'collection', id: c.id })}><span className="rowTitle">{c.name}</span></button>}
                  <button type="button" className="icon rowAdd" aria-label={`New request in ${c.name}`} title="New request here" onClick={() => ws.startNew(c.id)}>+</button>
                  <Menu label={`More for ${c.name}`} items={[
                    ['New request', () => ws.startNew(c.id)],
                    ['New folder', async () => { const n = await ask('New folder'); if (n) await ws.addFolder(c.id, n) }],
                    ['Run collection…', () => ws.setView({ kind: 'runner', collectionId: c.id, folderId: null })],
                    ['Sort by name', () => void ws.sortByName(c.id, null)],
                    ['View docs', () => ws.setView({ kind: 'docs', collectionId: c.id })],
                    ['Mock server…', () => ws.setView({ kind: 'mock', collectionId: c.id })],
                    ['Rename', () => setRenaming({ kind: 'collection', id: c.id })],
                    ['Duplicate', async () => { const d = await ws.duplicateCollection(c); ws.setView({ kind: 'collection', id: d.id }) }],
                    ['Export collection', () => onExportCollection(c)],
                    ...(onShare ? [['Share as HTML…', () => onShare({ kind: 'collection', collectionId: c.id })] as [string, () => void]] : []),
                    ...ws.spaces.filter((x) => x.id !== ws.activeSpaceId).map((x) => [`Move to “${x.name}”`, () => void ws.moveToSpace('collection', c.id, x.id)] as [string, () => void]),
                    ...(onExportPostman ? [['Export as Postman collection', () => onExportPostman(c)] as [string, () => void]] : []),
                    ['Delete', async () => { if (await confirm(`Delete “${c.name}” and everything in it? You can undo this right after.`)) await ws.removeCollection(c.id) }, 'danger'],
                  ]} />
                </div>
                {open && <ul>{kids}{!kids.length && <li className="muted small pad">No requests yet.</li>}</ul>}
              </li>
            )
          })}
          {loose.length > 0 && <li className="folder"><div className="row label muted small">Not in a collection</div><ul>{loose.map(reqRow)}</ul></li>}
          {!ws.collections.length && !loose.length && (
            <li className="muted small pad">Saved requests show up here. Make a request and press Save, or import a Postman collection or OpenAPI file from the menu.</li>
          )}
        </ul>
      </>}

      {tab === 'history' && <>
        <div className="sideTools">
          <span className="muted small grow">Last {ws.history.length} sent</span>
          {ws.history.length > 0 && <button type="button" className="btn small" onClick={async () => { if (await confirm('Clear all history?')) await ws.clearHistory() }}>Clear</button>}
        </div>
        <ul className="tree">
          {ws.history.map((h) => (
            <li key={h.id} className="row">
              <button type="button" className="rowMain hist" onClick={() => ws.openHistory(h)} title={h.sent.url}>
                <Method m={h.sent.method} />
                <span className="rowName">{h.sent.url.replace(/^https?:\/\//, '')}</span>
                <span className={`hstat ${h.response ? statusTone(h.response.status) : 'bad'}`}>{h.response ? h.response.status : '—'}</span>
                <span className="muted tiny">{timeAgo(h.at)}</span>
              </button>
            </li>
          ))}
          {!ws.history.length && <li className="muted small pad">Requests you send are listed here.</li>}
        </ul>
      </>}

      {tab === 'flows' && <>
        <div className="sideTools">
          <span className="muted small grow">Chain requests with conditions and loops</span>
          <button type="button" className="btn small" onClick={async () => {
            const n = await ask('New flow', 'New flow'); if (n) { const f = await ws.addFlow(n); ws.setView({ kind: 'flow', id: f.id }) }
          }}>+ New</button>
        </div>
        <ul className="tree">
          {ws.flows.slice().sort((a, b) => a.name.localeCompare(b.name)).map((f) => (
            <li key={f.id} className={`row ${ws.view.kind === 'flow' && ws.view.id === f.id ? 'on' : ''}`}>
              {isRenaming('flow', f.id) ? nameField(f.id, f.name, (name) => ws.updateFlow({ ...f, name })) : <button type="button" {...rowProps('flow', f.id)} className="rowMain" onClick={() => ws.setView({ kind: 'flow', id: f.id })}>
                <span className="rowName">{f.name}</span><span className="muted tiny">{f.nodes.length} block{f.nodes.length === 1 ? '' : 's'}</span>
              </button>}
              <Menu label={`More for ${f.name}`} items={[
                ['Rename', () => setRenaming({ kind: 'flow', id: f.id })],
                ['Duplicate', async () => { const c = await ws.duplicateFlow(f); ws.setView({ kind: 'flow', id: c.id }) }],
                ...ws.spaces.filter((x) => x.id !== ws.activeSpaceId).map((x) => [`Move to “${x.name}”`, () => void ws.updateFlow({ ...f, workspaceId: x.id })] as [string, () => void]),
                ['Delete', async () => { if (await confirm(`Delete flow “${f.name}”? You can undo this right after.`)) await ws.removeFlow(f.id) }, 'danger'],
              ]} />
            </li>
          ))}
          {!ws.flows.length && <li className="muted small pad">A flow wires saved requests together, like log in → keep the token → if admin, list orders → for each order, check it. Make one with + New.</li>}
        </ul>
      </>}

      {tab === 'comparisons' && <>
        <div className="sideTools">
          <span className="muted small grow">Old and new responses side by side</span>
          <button type="button" className="btn small" onClick={async () => {
            const n = await ask('New comparison', 'New comparison')
            if (!n) return
            const env = ws.settings.activeEnvId && ws.environments.some((e) => e.id === ws.settings.activeEnvId) ? ws.settings.activeEnvId : null
            const c = await ws.addComparison({ name: n, oldEnvId: env, newEnvId: env }); ws.setView({ kind: 'compare', id: c.id })
          }}>+ New</button>
        </div>
        <ul className="tree">
          {ws.comparisons.slice().sort((a, b) => a.name.localeCompare(b.name)).map((c) => (
            <li key={c.id} className={`row ${ws.view.kind === 'compare' && ws.view.id === c.id ? 'on' : ''}`}>
              {isRenaming('comparison', c.id) ? nameField(c.id, c.name, (name) => ws.updateComparison({ ...c, name })) : <button type="button" {...rowProps('comparison', c.id)} className="rowMain" onClick={() => ws.setView({ kind: 'compare', id: c.id })}>
                <span className="rowName">{c.name}</span>
              </button>}
              <Menu label={`More for ${c.name}`} items={[
                ['Rename', () => setRenaming({ kind: 'comparison', id: c.id })],
                ['Duplicate', async () => { const d = await ws.duplicateComparison(c); ws.setView({ kind: 'compare', id: d.id }) }],
                ...ws.spaces.filter((x) => x.id !== ws.activeSpaceId).map((x) => [`Move to “${x.name}”`, () => void ws.updateComparison({ ...c, workspaceId: x.id })] as [string, () => void]),
                ['Delete', async () => { if (await confirm(`Delete comparison “${c.name}”? You can undo this right after.`)) await ws.removeComparison(c.id) }, 'danger'],
              ]} />
            </li>
          ))}
          {!ws.comparisons.length && <li className="muted small pad">A comparison runs requests against an old and a new API and shows how the responses differ, for migrations and new versions. Start one with Compare with… on a request, or + New.</li>}
        </ul>
      </>}

      {tab === 'environments' && <>
        <div className="sideTools">
          <span className="muted small grow">Variable sets, like local and prod</span>
          <button type="button" className="btn small" onClick={async () => {
            const n = await ask('New environment'); if (n) { const e = await ws.addEnvironment(n); ws.setView({ kind: 'environment', id: e.id }) }
          }}>+ New</button>
        </div>
        <ul className="tree">
          <li className={`row ${ws.view.kind === 'globals' ? 'on' : ''}`}>
            <button type="button" className="rowMain" onClick={() => ws.setView({ kind: 'globals' })}>
              <span className="rowName">Globals</span><span className="muted tiny">{ws.globals.length} variable{ws.globals.length === 1 ? '' : 's'}, always on</span>
            </button>
          </li>
          {ws.environments.map((e) => (
            <li key={e.id} className={`row ${ws.view.kind === 'environment' && ws.view.id === e.id ? 'on' : ''}`}>
              {isRenaming('environment', e.id) ? nameField(e.id, e.name, (name) => ws.updateEnvironment({ ...e, name })) : <button type="button" {...rowProps('environment', e.id)} className="rowMain" onClick={() => ws.setView({ kind: 'environment', id: e.id })}>
                <span className="rowName">{e.name}</span>
                {ws.settings.activeEnvId === e.id && <span className="pill">active</span>}
              </button>}
              <Menu label={`More for ${e.name}`} items={[
                ['Use', () => ws.setSettings({ activeEnvId: e.id })],
                ['Duplicate', async () => { const c = await ws.duplicateEnvironment(e); ws.setView({ kind: 'environment', id: c.id }) }],
                ['Rename', () => setRenaming({ kind: 'environment', id: e.id })],
                ...ws.spaces.filter((x) => x.id !== ws.activeSpaceId).map((x) => [`Move to “${x.name}”`, () => void ws.moveToSpace('environment', e.id, x.id)] as [string, () => void]),
                ['Delete', async () => { if (await confirm(`Delete environment “${e.name}”? You can undo this right after.`)) await ws.removeEnvironment(e.id) }, 'danger'],
              ]} />
            </li>
          ))}
          {!ws.environments.length && <li className="muted small pad">Make an environment to keep base URLs and tokens out of your requests, then use them as <code>{'{{name}}'}</code>.</li>}
        </ul>
      </>}
      </div>}
      {!collapsed && (
        <div className="resizer" role="separator" aria-orientation="vertical" aria-label="Resize the sidebar" tabIndex={0}
          aria-valuemin={MIN_W} aria-valuemax={MAX_W} aria-valuenow={width} title="Drag to resize; double-click to reset"
          onPointerDown={(e) => { e.preventDefault(); (e.target as HTMLElement).setPointerCapture(e.pointerId); resizing.current = { x: e.clientX, w: width }; document.body.classList.add('resizing') }}
          onPointerMove={(e) => { if (resizing.current) setWidth(clampW(resizing.current.w + e.clientX - resizing.current.x)) }}
          onPointerUp={(e) => { if (!resizing.current) return; resizing.current = null; document.body.classList.remove('resizing'); setW(width); (e.target as HTMLElement).releasePointerCapture?.(e.pointerId) }}
          onDoubleClick={() => setW(DEFAULT_W)}
          onKeyDown={(e) => {
            const step = e.shiftKey ? 64 : 16
            if (e.key === 'ArrowLeft') { e.preventDefault(); setW(width - step) }
            else if (e.key === 'ArrowRight') { e.preventDefault(); setW(width + step) }
            else if (e.key === 'Home') { e.preventDefault(); setW(MIN_W) }
            else if (e.key === 'End') { e.preventDefault(); setW(MAX_W) }
          }} />
      )}
      {ctx.node}
    </aside>
  )
}
