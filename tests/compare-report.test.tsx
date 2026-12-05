/** A comparison across a collection: the report, setup, writes, filters and the settings panel. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import * as db from '../src/core/db'
import { newComparison, pairKeyOf, type Comparison } from '../src/core/compare'
import { InlineEngine } from '../src/core/scriptPipeline'
import { kv, newCollection, newEnvironment, newRequest, type HttpResponse, type PreparedRequest, type RequestDef } from '../src/core/types'
import type { Transport } from '../src/core/transport'
import { useWorkspace, type WorkspaceApi } from '../src/ui/useWorkspace'
import { CompareView } from '../src/ui/CompareView'

const BODIES: Record<string, string> = {
  'https://old.test/a': '{"x":1}', 'https://new.test/a': '{"x":1}',
  'https://old.test/b': '{"x":1}', 'https://new.test/b': '{"x":2}',
  'https://old.test/c': '{"t":1}', 'https://new.test/c': '{"t":2}',
  'https://old.test/d': '{"made":1}', 'https://new.test/d': '{"made":1}',
  'https://old.test/login': '{"ok":true}', 'https://new.test/login': '{"ok":true}',
}
let sent: string[] = []
const transport: Transport = {
  label: 'Fake', unrestricted: true,
  send: async (p: PreparedRequest): Promise<HttpResponse> => { sent.push(`${p.method} ${p.url}`); const body = BODIES[p.url] ?? '{}'; return { status: 200, statusText: 'OK', headers: [], body, binary: false, size: body.length, timeMs: 1 } },
}
const engine = new InlineEngine()
let reqs: Record<string, RequestDef>, comparison: Comparison
beforeEach(async () => {
  await db.resetForTests(); localStorage.clear(); sent = []
  const col = newCollection('Shop'); await db.putCollection(col)
  reqs = {}
  for (const [i, [name, method, path]] of ([['Login', 'GET', 'login'], ['A', 'GET', 'a'], ['B', 'GET', 'b'], ['C', 'GET', 'c'], ['D', 'POST', 'd']] as const).entries()) {
    reqs[name] = newRequest({ name, method, url: `{{base}}/${path}`, collectionId: col.id, sort: i + 1 }); await db.putRequest(reqs[name])
  }
  const legacy = { ...newEnvironment('Legacy'), variables: [kv('base', 'https://old.test')] }
  const v2 = { ...newEnvironment('V2'), variables: [kv('base', 'https://new.test')] }
  await db.putEnvironment(legacy); await db.putEnvironment(v2)
  comparison = newComparison('Migration', { oldEnvId: legacy.id, newEnvId: v2.id, scope: { collectionId: col.id, folderId: null } })
  comparison.rules.push({ id: 'acc', pairKey: pairKeyOf(reqs.C.id), kind: 'accept', accept: { change: 'changed', path: 't', from: 1, to: 2 } })
  await db.putComparison(comparison)
})
afterEach(() => cleanup())

let ws!: WorkspaceApi
function Screen() {
  ws = useWorkspace({ transport, engine })
  if (!ws.ready) return null
  return <CompareView ws={ws} id={comparison.id} pair={ws.view.kind === 'compare' ? ws.view.pair : undefined} />
}
const open = async () => { render(<Screen />); await screen.findByRole('table', { name: 'Pairs' }) }
const run = async () => {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Run( again)?$/ })) })
  await screen.findByRole('button', { name: 'Run again' })
}
const pairRows = () => within(screen.getByRole('table', { name: 'Pairs' })).getAllByRole('row').filter((r) => r.querySelector('.compareState'))
const states = () => Object.fromEntries(pairRows().map((r) => [r.querySelector('.rowName')!.textContent, r.querySelector('.compareState')!.textContent]))
const stored = () => ws.allComparisons.find((c) => c.id === comparison.id)!
const menuItem = (pair: string, item: string) => within(screen.getByLabelText(`More for ${pair}`).closest('details')!).getByRole('menuitem', { name: item })

describe('the report', () => {
  it('runs a scope and shows states per pair', async () => {
    await open()
    expect(states()).toEqual({ Login: 'not run', A: 'not run', B: 'not run', C: 'not run', D: 'not run' })
    await run()
    expect(states()).toEqual({ Login: 'matches', A: 'matches', B: '1 new', C: 'expected only', D: 'skipped (writes off)' })
    expect(screen.getByLabelText('Run summary').textContent).toMatch(/5 pairs · 2 match · 1 expected only · 1 with new differences · 1 skipped · 0 errors/)
    expect(sent.filter((s) => s.startsWith('POST'))).toEqual([])
    expect(sent.filter((s) => s.endsWith('/b'))).toEqual(['GET https://old.test/b', 'GET https://new.test/b'])
  })
  it('writes off shows skipped and the toggle warns with both environment names', async () => {
    await open()
    const warning = 'POST, PUT, PATCH, DELETE and browser logins will create, change or delete data on Legacy and on V2.'
    expect(screen.queryByText(warning)).toBeNull()
    await act(async () => { fireEvent.click(screen.getByRole('checkbox', { name: 'Also run POST, PUT, PATCH, DELETE and browser logins' })) })
    await waitFor(() => expect(stored().allowWrites).toBe(true))
    expect(screen.getAllByText(warning)).toHaveLength(2) // in the settings and above the report
    await run()
    expect(states().D).toBe('matches')
    expect(sent.filter((s) => s.startsWith('POST'))).toEqual(['POST https://old.test/d', 'POST https://new.test/d'])
  })
  it('Run as setup moves the pair to the Setup group', async () => {
    await open()
    await act(async () => { fireEvent.click(menuItem('Login', 'Run as setup')) })
    await waitFor(() => expect(stored().setup).toEqual([reqs.Login.id]))
    const setup = () => screen.getByRole('rowgroup', { name: 'Setup' })
    expect(within(setup()).getByText('Login')).toBeTruthy()
    await run()
    expect(within(setup()).getByText('Login').closest('tr')!.querySelector('.compareState')!.textContent).toBe('old 200 · new 200')
    expect(sent.slice(0, 2)).toEqual(['GET https://old.test/login', 'GET https://new.test/login'])
    await act(async () => { fireEvent.click(menuItem('Login', 'Compare it instead')) })
    await waitFor(() => expect(stored().setup).toEqual([]))
    expect(screen.queryByRole('rowgroup', { name: 'Setup' })).toBeNull()
  })
  it('open a pair and go back', async () => {
    await open(); await run()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'B' })) })
    const diffs = await screen.findByRole('table', { name: 'Differences' })
    expect(within(diffs).getAllByRole('row')[0].querySelector('td')!.textContent).toBe('x') // the run's result, not sent again
    expect(sent.filter((s) => s.endsWith('/b'))).toHaveLength(2)
    await act(async () => { fireEvent.click(within(diffs).getByRole('button', { name: 'Accept' })) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '← Report' })) })
    await screen.findByRole('table', { name: 'Pairs' })
    expect(states().B).toBe('expected only') // the accept counts in the report without running again
  })
  it('row buttons sit in ordinary table cells (a flex cell leaves the row tint and line short)', async () => {
    await open(); await run()
    expect(document.querySelectorAll('.compareActions').length).toBeGreaterThan(0)
    expect(document.querySelector('td.compareActions')).toBeNull()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'B' })) })
    await screen.findByRole('table', { name: 'Differences' })
    expect(document.querySelectorAll('.compareActions').length).toBeGreaterThan(0)
    expect(document.querySelector('td.compareActions')).toBeNull()
  })
  it('filter by state', async () => {
    await open(); await run()
    fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'new' } })
    expect(Object.keys(states())).toEqual(['B'])
    fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'skipped' } })
    expect(Object.keys(states())).toEqual(['D'])
    fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'all' } })
    expect(Object.keys(states())).toHaveLength(5)
  })
  it('Use a different request for the new side… makes an explicit pair and keeps its rules', async () => {
    await open()
    await act(async () => { fireEvent.click(menuItem('C', 'Use a different request for the new side…')) })
    await screen.findByRole('button', { name: 'Compare' }) // the pair view
    const view = screen.getByLabelText('New side')
    expect((view as HTMLSelectElement).value).toBe('')
    expect((screen.getByLabelText('Old side') as HTMLSelectElement).value).toBe(`request:${reqs.C.id}`)
    const pair = stored().pairs[0]
    expect(pair).toMatchObject({ old: { kind: 'request', requestId: reqs.C.id }, new: { kind: 'request', requestId: '' } })
    expect(stored().rules.find((r) => r.id === 'acc')!.pairKey).toBe(pair.id)
  })
})

describe('a scope that was deleted', () => {
  it('the report and the settings say the folder is gone, and nothing from it runs', async () => {
    await db.putComparison({ ...comparison, scope: { collectionId: comparison.scope!.collectionId, folderId: 'deleted-folder' } })
    render(<Screen />)
    const notes = await screen.findAllByText('The folder this comparison runs was deleted. Pick another one in Settings.')
    expect(notes.length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: 'A' })).toBeNull()
  })
})

describe('settings', () => {
  it('orphaned rules are listed with Delete', async () => {
    comparison.rules.push({ id: 'gone', pairKey: 'req:gone', kind: 'ignore', path: 'id' })
    await db.putComparison(comparison)
    await open()
    const list = screen.getByRole('list', { name: 'Rules for pairs that are gone' })
    expect(list.textContent).toContain('Ignore id')
    await act(async () => { fireEvent.click(within(list).getByRole('button', { name: 'Delete' })) })
    await waitFor(() => expect(stored().rules.map((r) => r.id)).not.toContain('gone'))
    expect(screen.queryByRole('list', { name: 'Rules for pairs that are gone' })).toBeNull()
  })
  it('a list can be matched by a key instead of by position', async () => {
    await open()
    fireEvent.change(screen.getByLabelText('List path'), { target: { value: 'items' } })
    fireEvent.change(screen.getByLabelText('Match items by'), { target: { value: 'id' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add' })) })
    await waitFor(() => expect(stored().rules.at(-1)).toMatchObject({ kind: 'arrayKey', path: 'items', key: 'id', pairKey: null }))
    expect(screen.getByRole('list', { name: 'Rules' }).textContent).toContain('Match items of items by id')
  })
  it('a list path that can’t be read is refused, not saved', async () => {
    await open()
    const before = stored().rules.length
    fireEvent.change(screen.getByLabelText('List path'), { target: { value: '["data.items' } })
    fireEvent.change(screen.getByLabelText('Match items by'), { target: { value: 'id' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add' })) })
    expect(screen.getByRole('alert').textContent).toContain('can’t be read')
    expect(stored().rules).toHaveLength(before)
  })
  it('scope, name and environments change from the panel', async () => {
    await open()
    fireEvent.change(screen.getByLabelText('Scope'), { target: { value: '' } })
    await waitFor(() => expect(stored().scope).toBeNull())
    const name = screen.getByLabelText('Comparison name')
    fireEvent.change(name, { target: { value: 'Users v2' } }); fireEvent.blur(name)
    await waitFor(() => expect(stored().name).toBe('Users v2'))
    fireEvent.change(screen.getByLabelText('New environment'), { target: { value: '' } })
    await waitFor(() => expect(stored().newEnvId).toBeNull())
  })
})
