import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { parse, stringify } from 'yaml'
import * as db from '../src/core/db'
import { exportWorkspace, importData, skipPresent } from '../src/core/backup'
import { newComparison, pairKeyOf, type Comparison } from '../src/core/compare'
import { filesToWorkspace, reIdTaken, workspaceToFiles } from '../src/core/workspaceFiles'
import { newCollection, newEnvironment, newRequest } from '../src/core/types'
import type { Transport } from '../src/core/transport'
import { useWorkspace } from '../src/ui/useWorkspace'

beforeEach(async () => { await db.resetForTests(); localStorage.clear() })
afterEach(() => cleanup())

const transport: Transport = { label: 'fake', unrestricted: true, send: async () => ({ status: 200, statusText: 'OK', headers: [], body: '{}', binary: false, size: 2, timeMs: 1 }) }

function sample() {
  const col = newCollection('Shop')
  const a = newRequest({ name: 'Login', collectionId: col.id, sort: 1 })
  const b = newRequest({ name: 'User', collectionId: col.id, sort: 2 })
  const b2 = newRequest({ name: 'Account', collectionId: col.id, sort: 3 })
  const legacy = newEnvironment('Legacy'), v2 = newEnvironment('V2')
  const c: Comparison = newComparison('Migration', {
    oldEnvId: legacy.id, newEnvId: v2.id, scope: { collectionId: col.id, folderId: null }, setup: [a.id], allowWrites: false,
    pairs: [{ id: 'p1', old: { kind: 'request', requestId: b.id }, new: { kind: 'request', requestId: b2.id } }],
  })
  c.rules.push({ id: 'r1', pairKey: pairKeyOf(a.id), kind: 'ignore', path: 'token' })
  return { col, a, b, b2, legacy, v2, c }
}

describe('database', () => {
  it('stores comparisons next to everything else, and a v4 database upgrades keeping its flows', async () => {
    // A v4 database, as 0.3.0 left it.
    await new Promise<void>((res, rej) => {
      const r = indexedDB.open('dispatch', 4)
      r.onupgradeneeded = () => { const d = r.result; for (const s of ['requests', 'collections', 'environments', 'folders', 'flows']) d.createObjectStore(s, { keyPath: 'id' }); d.createObjectStore('history', { keyPath: 'id' }).createIndex('at', 'at'); d.createObjectStore('meta'); d.createObjectStore('backups', { keyPath: 'id' }).createIndex('at', 'at') }
      r.onsuccess = () => { const t = r.result.transaction('flows', 'readwrite'); t.objectStore('flows').put({ id: 'f1', name: 'Old flow', nodes: [], edges: [], docs: '', updatedAt: 1 }); t.oncomplete = () => { r.result.close(); res() }; t.onerror = () => rej(t.error) }
      r.onerror = () => rej(r.error)
    })
    expect((await db.listFlows()).map((f) => f.name)).toEqual(['Old flow'])
    const { c } = sample()
    await db.putComparison(c)
    expect(await db.listComparisons()).toEqual([c])
    await db.deleteComparison(c.id)
    expect(await db.listComparisons()).toEqual([])
  })
  it('older records get every field when read', async () => {
    await db.putComparison({ id: 'x', name: 'Bare' } as Comparison)
    expect((await db.listComparisons())[0]).toMatchObject({ id: 'x', pairs: [], rules: [], setup: [], allowWrites: false, scope: null })
  })
})

describe('backups', () => {
  it('export/import keeps comparisons and points them at the imported requests and environments', () => {
    const { col, a, b, b2, legacy, v2, c } = sample()
    const r = importData(JSON.parse(exportWorkspace({ collections: [col], folders: [], requests: [a, b, b2], environments: [legacy, v2], comparisons: [c] })))
    const got = r.comparisons![0]
    expect(got.id).not.toBe(c.id)
    const byName = (n: string) => r.requests.find((x) => x.name === n)!.id
    expect(got.scope).toEqual({ collectionId: r.collections[0].id, folderId: null })
    expect(got.setup).toEqual([byName('Login')])
    expect(got.pairs[0]).toMatchObject({ id: 'p1', old: { requestId: byName('User') }, new: { requestId: byName('Account') } })
    expect(got.oldEnvId).toBe(r.environments.find((e) => e.name === 'Legacy')!.id)
    expect(got.rules.find((x) => x.id === 'r1')!.pairKey).toBe(pairKeyOf(byName('Login')))
    expect(r.origins![got.id]).toBe(c.id)
  })
  it('skipPresent drops a comparison already here, and a new one keeps pointing at what is here', () => {
    const { col, a, b, b2, legacy, v2, c } = sample()
    const other = newComparison('Second', { oldEnvId: legacy.id, setup: [a.id] })
    const r = importData(JSON.parse(exportWorkspace({ collections: [col], folders: [], requests: [a, b, b2], environments: [legacy, v2], comparisons: [c, other] })))
    const here = { collections: new Set([col.id]), environments: new Set([legacy.id, v2.id]), flows: new Set<string>(), requests: new Set([a.id, b.id, b2.id]), comparisons: new Set([c.id]) }
    const { result, rest, skipped } = skipPresent(r, here)
    expect(skipped.comparisons).toBe(1)
    expect(rest.comparisons!.map((x) => x.name)).toEqual(['Migration'])
    expect(result.comparisons!.map((x) => x.name)).toEqual(['Second'])
    expect(result.comparisons![0]).toMatchObject({ oldEnvId: legacy.id, setup: [a.id] })
  })
})

describe('workspace files', () => {
  const y = (v: unknown) => stringify(v, { lineWidth: 0 })
  it('round-trips at comparisons/<slug>.compare.yaml, with distinct slugs', () => {
    const { c } = sample()
    const twin = { ...newComparison('Migration'), id: 'zz' }
    const files = workspaceToFiles({ space: { id: 's1', name: 'S' }, collections: [], folders: [], requests: [], environments: [], flows: [], comparisons: [c, twin] }, y)
    expect(files.map((f) => f.path).filter((p) => p.startsWith('comparisons/')).sort()).toEqual(['comparisons/migration-2.compare.yaml', 'comparisons/migration.compare.yaml'])
    const back = filesToWorkspace(files, parse, { collections: [], folders: [], requests: [], environments: [] })
    const got = back.comparisons.find((x) => x.id === c.id)!
    expect({ ...got, updatedAt: 0, workspaceId: undefined }).toEqual({ ...c, updatedAt: 0, workspaceId: undefined })
    expect(got.workspaceId).toBe('s1')
  })
  it('a copied folder gives taken comparisons new ids', () => {
    const { c } = sample()
    const files = workspaceToFiles({ space: { id: 's1', name: 'S' }, collections: [], folders: [], requests: [], environments: [], flows: [], comparisons: [c] }, y)
    const r = reIdTaken(filesToWorkspace(files, parse, { collections: [], folders: [], requests: [], environments: [] }), new Set([c.id]))
    expect(r.comparisons[0].id).not.toBe(c.id)
  })
})

describe('in the app', () => {
  it('add, rename, duplicate; remove goes to the trash and Undo brings it back', async () => {
    const h = renderHook(() => useWorkspace({ transport })).result
    await waitFor(() => expect(h.current.ready).toBe(true))
    const c = await act(() => h.current.addComparison({ name: 'Migration' }))
    expect(h.current.comparisons.map((x) => x.name)).toEqual(['Migration'])
    await act(() => h.current.updateComparison({ ...c, name: 'Users v2' }))
    expect((await db.listComparisons())[0].name).toBe('Users v2')
    await act(() => h.current.duplicateComparison(h.current.comparisons[0]))
    expect(h.current.comparisons.map((x) => x.name).sort()).toEqual(['Users v2', 'Users v2 copy'])
    await act(() => h.current.removeComparison(c.id))
    expect(h.current.comparisons.map((x) => x.name)).toEqual(['Users v2 copy'])
    await act(() => h.current.updateComparison({ ...c, name: 'late save' })) // a late save doesn't bring it back
    expect((await db.listComparisons()).map((x) => x.name)).toEqual(['Users v2 copy'])
    expect(await act(() => h.current.undoDelete())).toBe('“Users v2”')
    expect(h.current.comparisons.map((x) => x.name).sort()).toEqual(['Users v2', 'Users v2 copy'])
    expect((await db.listComparisons()).length).toBe(2)
  })
  it('a backup restore brings comparisons back', async () => {
    const h = renderHook(() => useWorkspace({ transport })).result
    await waitFor(() => expect(h.current.ready).toBe(true))
    await act(() => h.current.addComparison({ name: 'Kept' }))
    await act(() => h.current.backupNow())
    await act(() => h.current.removeComparison(h.current.comparisons[0].id))
    await act(() => h.current.restoreBackup(h.current.backups.find((b) => b.reason === 'manual')!.id))
    expect(h.current.comparisons.map((x) => x.name)).toEqual(['Kept'])
  })
})
