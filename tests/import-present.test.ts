/** Importing a Dispatch backup into the workspace it came from skips what is already there (Windows round 2). */
import { describe, expect, it } from 'vitest'
import { exportWorkspace, importFile, skipPresent } from '../src/core/backup'
import { newCollection, newEnvironment, newFolder, newRequest } from '../src/core/types'
import { newFlow, newNode } from '../src/core/flows'

function workspace() {
  const shop = newCollection('Shop'), pets = newCollection('Pets')
  const admin = newFolder(shop.id, 'Admin')
  const items = newRequest({ name: 'Items', url: 'https://s.test/items', collectionId: shop.id, folderId: admin.id })
  const dogs = newRequest({ name: 'Dogs', url: 'https://p.test/dogs', collectionId: pets.id })
  const env = newEnvironment('Staging')
  const flow = newFlow('Smoke'); const step = newNode('request', 300, 140); step.config.requestId = items.id; flow.nodes.push(step)
  return { shop, pets, admin, items, dogs, env, flow, all: { collections: [shop, pets], folders: [admin], requests: [items, dogs], environments: [env], flows: [flow] } }
}
const ids = (xs: { id: string }[]) => new Set(xs.map((x) => x.id))

describe('skipPresent', () => {
  it('drops what is already here and keeps flows pointing at the requests that stay', () => {
    const w = workspace()
    const r = importFile(exportWorkspace(w.all))
    // Here: Shop, Staging and Smoke exist; Pets was deleted since the backup.
    const { result, rest, skipped } = skipPresent(r, {
      collections: new Set([w.shop.id]), environments: new Set([w.env.id]), flows: new Set(), requests: ids([w.items]),
    })
    expect(skipped).toEqual({ collections: 1, environments: 1, flows: 0, requests: 0, comparisons: 0 })
    expect(result.collections.map((c) => c.name)).toEqual(['Pets'])
    expect(result.requests.map((x) => x.name)).toEqual(['Dogs'])
    expect(result.folders).toEqual([])
    expect(result.environments).toEqual([])
    // The flow comes in and its block runs the Items request that is already here.
    expect(result.flows!.map((f) => f.name)).toEqual(['Smoke'])
    expect(result.flows![0].nodes.find((n) => n.type === 'request')!.config.requestId).toBe(w.items.id)
    // What was skipped can still come in as copies, complete and consistent.
    expect(rest.collections.map((c) => c.name)).toEqual(['Shop'])
    expect(rest.folders.map((f) => f.name)).toEqual(['Admin'])
    expect(rest.requests.map((x) => x.name)).toEqual(['Items'])
    expect(rest.requests[0].folderId).toBe(rest.folders[0].id)
    expect(rest.environments.map((e) => e.name)).toEqual(['Staging'])
    expect(rest.requests[0].id).not.toBe(w.items.id)
  })
  it('skips a whole backup imported back into the same workspace', () => {
    const w = workspace()
    const r = importFile(exportWorkspace(w.all))
    const { result, skipped } = skipPresent(r, {
      collections: ids(w.all.collections), environments: ids(w.all.environments), flows: ids(w.all.flows), requests: ids(w.all.requests),
    })
    expect(skipped).toEqual({ collections: 2, environments: 1, flows: 1, requests: 0, comparisons: 0 })
    expect([result.collections, result.folders, result.requests, result.environments, result.flows]).toEqual([[], [], [], [], []])
  })
  it('skips loose requests already here and leaves other formats alone', () => {
    const loose = newRequest({ name: 'Ping', url: 'https://x.test' })
    const r = importFile(exportWorkspace({ collections: [], folders: [], requests: [loose], environments: [] }))
    expect(skipPresent(r, { collections: new Set(), environments: new Set(), flows: new Set(), requests: ids([loose]) }).skipped.requests).toBe(1)
    const postman = importFile(JSON.stringify({ info: { name: 'P', schema: 'collection/v2.1.0' }, item: [] }))
    const { result } = skipPresent(postman, { collections: new Set(), environments: new Set(), flows: new Set(), requests: new Set() })
    expect(result).toBe(postman)
  })
})
