/** Duplicate on a collection's ⋯ menu: a full copy (folders, requests, order, variables), never linked to a folder. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { App } from '../src/ui/App'
import { listCollections, listFolders, listRequests, putCollection, resetForTests } from '../src/core/db'
import type { HttpResponse } from '../src/core/types'
import type { Transport } from '../src/core/transport'

const transport: Transport = {
  label: 'Fake', unrestricted: true,
  send: async (): Promise<HttpResponse> => ({ status: 200, statusText: 'OK', headers: [], body: '{}', binary: false, size: 2, timeMs: 1 }),
}
beforeEach(async () => { await resetForTests() })
afterEach(() => cleanup())

describe('duplicate a collection', () => {
  it('copies folders, requests, their order and the variables, under new ids, unlinked', async () => {
    render(<App transport={transport} />)
    await screen.findByLabelText('URL', undefined, { timeout: 5000 })
    const file = new File([JSON.stringify({
      info: { name: 'Shop', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
      variable: [{ key: 'baseUrl', value: 'https://s.test' }],
      item: [
        { name: 'Zebra', request: { method: 'GET', url: '{{baseUrl}}/z' } },
        { name: 'Orders', item: [
          { name: 'List orders', request: { method: 'GET', url: '{{baseUrl}}/orders' } },
          { name: 'Add order', request: { method: 'POST', url: '{{baseUrl}}/orders' } },
        ] },
        { name: 'Apple', request: { method: 'GET', url: '{{baseUrl}}/a' } },
      ],
    })], 'shop.json', { type: 'application/json' })
    await act(async () => { fireEvent.change(document.querySelector('input[aria-label="Import file"]')!, { target: { files: [file] } }) })
    await screen.findByText(/Imported 1 collection/, undefined, { timeout: 5000 })
    // Pretend the original is kept in a folder on disk: the copy must not write into the same folder.
    const [orig0] = await listCollections()
    await act(async () => { await putCollection({ ...orig0, linkedDir: 'C:/work/shop' }) })

    const side = within(screen.getByRole('complementary', { name: 'Library' }))
    fireEvent.contextMenu(side.getByRole('button', { name: 'Shop' }))
    await act(async () => { fireEvent.click(within(screen.getByRole('menu', { name: 'More for Shop' })).getByRole('menuitem', { name: /^Duplicate$/ })) })
    await side.findByRole('button', { name: 'Shop copy' }, { timeout: 5000 })

    const cols = await listCollections()
    expect(cols.map((c) => c.name).sort()).toEqual(['Shop', 'Shop copy'])
    const orig = cols.find((c) => c.name === 'Shop')!
    const copy = cols.find((c) => c.name === 'Shop copy')!
    expect(copy.id).not.toBe(orig.id)
    expect(copy.linkedDir).toBe('')
    expect(copy.workspaceId).toBe(orig.workspaceId)
    expect(copy.variables.map((v) => [v.key, v.value])).toEqual(orig.variables.map((v) => [v.key, v.value]))
    expect(copy.variables.every((v) => !orig.variables.some((o) => o.id === v.id))).toBe(true)

    const folders = await listFolders(), requests = await listRequests()
    const tree = (cid: string) => {
      const level = (folderId: string | null): unknown[] => [
        ...folders.filter((f) => f.collectionId === cid && f.parentId === folderId).map((f) => ({ sort: f.sort, v: [f.name, level(f.id)] })),
        ...requests.filter((r) => r.collectionId === cid && (r.folderId ?? null) === folderId).map((r) => ({ sort: r.sort, v: `${r.method} ${r.name} ${r.url}` })),
      ].sort((a, b) => a.sort - b.sort).map((x) => x.v)
      return level(null)
    }
    expect(tree(copy.id)).toEqual(tree(orig.id))
    expect(tree(copy.id)).toEqual(['GET Zebra {{baseUrl}}/z', ['Orders', ['GET List orders {{baseUrl}}/orders', 'POST Add order {{baseUrl}}/orders']], 'GET Apple {{baseUrl}}/a'])
    // New ids everywhere, and the original is untouched.
    const ids = (cid: string) => [...folders.filter((f) => f.collectionId === cid).map((f) => f.id), ...requests.filter((r) => r.collectionId === cid).map((r) => r.id)]
    expect(ids(copy.id).filter((id) => ids(orig.id).includes(id))).toEqual([])
    expect(requests.filter((r) => r.collectionId === copy.id).every((r) => !r.folderId || folders.some((f) => f.id === r.folderId && f.collectionId === copy.id))).toBe(true)
    expect(orig.linkedDir).toBe('C:/work/shop')
  }, 20_000) // an import and a full App render: slow under a loaded full run
})
