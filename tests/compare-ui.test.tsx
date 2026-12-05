/** The pair view of a comparison, the Comparisons tab and "Compare with…". */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import * as db from '../src/core/db'
import { newComparison, type Comparison } from '../src/core/compare'
import { InlineEngine } from '../src/core/scriptPipeline'
import { newCollection, newEnvironment, newRequest, type Environment, type HttpResponse, type PreparedRequest, type RequestDef } from '../src/core/types'
import type { Transport } from '../src/core/transport'
import { useWorkspace, type WorkspaceApi } from '../src/ui/useWorkspace'
import { CompareView } from '../src/ui/CompareView'
import { App } from '../src/ui/App'

let body = '{}'
const transport: Transport = {
  label: 'Fake', unrestricted: true,
  send: async (_p: PreparedRequest): Promise<HttpResponse> => ({ status: 200, statusText: 'OK', headers: [], body, binary: false, size: body.length, timeMs: 1 }),
}
const engine = new InlineEngine()
let user: RequestDef, env: Environment
beforeEach(async () => {
  await db.resetForTests(); localStorage.clear(); body = '{}'
  const col = newCollection('Shop'); await db.putCollection(col)
  user = newRequest({ name: 'User', url: 'https://old.test/user', collectionId: col.id, sort: 1 }); await db.putRequest(user)
  env = newEnvironment('Legacy'); await db.putEnvironment(env)
})
afterEach(() => cleanup())

let ws!: WorkspaceApi
function Screen({ id }: { id: string }) {
  ws = useWorkspace({ transport, engine })
  return ws.ready ? <CompareView ws={ws} id={id} /> : null
}
/** A comparison of User (old) against a pasted reference (new). */
async function pairWith(reference: string): Promise<Comparison> {
  const c = newComparison('User compared', { pairs: [{ id: 'p1', old: { kind: 'request', requestId: user.id }, new: { kind: 'payload', status: 200, headers: [], body: reference } }] })
  await db.putComparison(c)
  render(<Screen id={c.id} />)
  await screen.findByRole('button', { name: 'Compare' })
  return c
}
const compare = async () => { await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Compare' })) }); await screen.findByLabelText('Summary') }
const summary = () => screen.getByLabelText('Summary').textContent
const rows = () => within(screen.getByRole('table', { name: 'Differences' })).getAllByRole('row').filter((r) => !r.classList.contains('quiet'))
const rowOf = (path: string) => rows().find((r) => r.querySelector('td')!.textContent === path)!
const stored = () => ws.allComparisons[0]

describe('the pair view', () => {
  it('a browser login on either side counts as a write, as in the run', async () => {
    const login = { ...newRequest({ name: 'Login', url: 'https://old.test/login', collectionId: user.collectionId, sort: 2 }), protocol: 'browser' as const }
    await db.putRequest(login)
    const c = newComparison('Logins', { pairs: [{ id: 'p1', old: { kind: 'request', requestId: login.id }, new: { kind: 'payload', status: 200, headers: [], body: '{}' } }] })
    await db.putComparison(c)
    render(<Screen id={c.id} />)
    await screen.findByRole('button', { name: 'Compare' })
    expect(screen.getByText(/skipped while writes are off/)).toBeTruthy()
  })
  it('paste a reference and compare', async () => {
    body = '{"a":2}'
    const c = newComparison('Ref', { pairs: [{ id: 'p1', old: { kind: 'request', requestId: user.id }, new: { kind: 'request', requestId: '' } }] })
    await db.putComparison(c)
    render(<Screen id={c.id} />)
    const pick = await screen.findByLabelText('New side')
    await act(async () => { fireEvent.change(pick, { target: { value: 'payload' } }) })
    await act(async () => { fireEvent.change(screen.getByLabelText('New side: reference JSON'), { target: { value: '{"a":1}' } }) })
    await compare()
    expect(rows().map((r) => [r.querySelector('td')!.textContent, r.textContent!.includes('changed')])).toEqual([['a', true]])
    expect(summary()).toContain('1 new · 0 expected · 0 ignored')
  })
  it('Accept moves a row to expected and it persists', async () => {
    body = '{"role":"admin"}'
    await pairWith('{"role":"ADMIN"}')
    await compare()
    await act(async () => { fireEvent.click(within(rowOf('role')).getByRole('button', { name: 'Accept' })) })
    await waitFor(() => expect(summary()).toContain('0 new · 1 expected · 0 ignored'))
    expect(stored().rules.at(-1)).toMatchObject({ pairKey: 'p1', kind: 'accept', accept: { change: 'changed', path: 'role', from: 'admin', to: 'ADMIN' } })
    expect((await db.listComparisons())[0].rules.at(-1)).toMatchObject({ kind: 'accept', pairKey: 'p1' })
    // Shown again with Undo, which takes the rule away.
    fireEvent.click(screen.getByRole('button', { name: 'Show' }))
    await act(async () => { fireEvent.click(within(rowOf('role')).getByRole('button', { name: 'Undo' })) })
    await waitFor(() => expect(summary()).toContain('1 new · 0 expected'))
  })
  it('Ignore for all endpoints stores pairKey null', async () => {
    body = '{"role":"admin"}'
    await pairWith('{"role":"ADMIN"}')
    await compare()
    await act(async () => { fireEvent.click(within(rowOf('role')).getByRole('menuitem', { name: 'Ignore for all endpoints' })) })
    await waitFor(() => expect(summary()).toContain('0 new · 0 expected · 1 ignored'))
    expect(stored().rules.at(-1)).toMatchObject({ pairKey: null, kind: 'ignore', path: 'role' })
  })
  it('selecting a row scrolls the panes to it', async () => {
    body = '{"a":1,"b":{"c":1}}'
    await pairWith('{"a":2,"b":{"c":2}}')
    await compare()
    fireEvent.click(rowOf('b.c'))
    const marked = (label: string) => within(screen.getByLabelText(label)).getAllByText((_t, el) => el?.getAttribute('aria-current') === 'true').map((e) => e.textContent!.trim())
    expect(marked('Old payload')).toEqual(['"c": 1'])
    expect(marked('New payload')).toEqual(['"c": 2'])
  })
  it('secret notice offers Ignore this path instead', async () => {
    body = '{"apiKey":"other"}'
    await pairWith('{"apiKey":"k-123"}')
    const note = screen.getByRole('note')
    expect(note.textContent).toContain('apiKey')
    await act(async () => { fireEvent.click(within(note).getByRole('button', { name: 'Ignore this path instead' })) })
    await waitFor(() => expect(screen.queryByRole('note')).toBeNull())
    expect(JSON.stringify(stored().pairs)).not.toContain('k-123')
    expect(stored().rules.at(-1)).toMatchObject({ kind: 'ignore', path: 'apiKey', pairKey: 'p1' })
  })
  it('a secret accepted for all endpoints is still flagged, and listed in Settings', async () => {
    const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXZhbHVl'
    body = JSON.stringify({ seen: JWT })
    await pairWith('{"seen":"plain"}')
    expect(screen.queryByRole('note')).toBeNull()
    await compare()
    await act(async () => { fireEvent.click(within(rowOf('seen')).getByRole('menuitem', { name: 'Accept for all endpoints' })) })
    await waitFor(() => expect(stored().rules.at(-1)).toMatchObject({ pairKey: null, kind: 'accept' }))
    expect(screen.getByRole('note').textContent).toContain('seen')
    expect(screen.getByRole('list', { name: 'Values that look like secrets' }).textContent).toContain('seen')
  })
  it('keyboard: arrows, a and i', async () => {
    body = '{"a":1,"b":1}'
    await pairWith('{"a":2,"b":2}')
    await compare()
    const table = screen.getByRole('table', { name: 'Differences' })
    const selected = () => rows().find((r) => r.getAttribute('aria-selected') === 'true')!.querySelector('td')!.textContent
    expect(selected()).toBe('a')
    fireEvent.keyDown(table, { key: 'ArrowDown' }); expect(selected()).toBe('b')
    fireEvent.keyDown(table, { key: 'ArrowUp' }); expect(selected()).toBe('a')
    fireEvent.keyDown(table, { key: 'ArrowDown' })
    await act(async () => { fireEvent.keyDown(table, { key: 'a' }) })
    await waitFor(() => expect(summary()).toContain('1 new · 1 expected · 0 ignored'))
    expect(selected()).toBe('a') // the list got shorter, so the selection moved to what is left
    await act(async () => { fireEvent.keyDown(table, { key: 'i' }) })
    await waitFor(() => expect(summary()).toContain('0 new · 1 expected · 1 ignored'))
    expect(stored().rules.slice(-2).map((r) => [r.kind, (r as { path?: string }).path ?? (r as { accept?: { path: string } }).accept?.path])).toEqual([['accept', 'b'], ['ignore', 'a']])
  })
  it('keyboard: the buttons name their keys, Enter reaches the selected row’s actions', async () => {
    body = '{"a":1,"b":1}'
    await pairWith('{"a":2,"b":2}')
    await compare()
    const table = screen.getByRole('table', { name: 'Differences' })
    const acc = within(rowOf('b')).getByRole('button', { name: 'Accept' })
    expect(acc.getAttribute('title')).toBe('Accept (a)')
    expect(acc.getAttribute('aria-keyshortcuts')).toBe('a')
    expect(within(rowOf('b')).getByRole('button', { name: 'Ignore' }).getAttribute('title')).toBe('Ignore (i)')
    fireEvent.keyDown(table, { key: 'ArrowDown' })
    fireEvent.keyDown(table, { key: 'Enter' })
    expect(document.activeElement).toBe(acc)
    // The status field isn't styled as the summary row.
    expect(document.querySelector('input.compareStatus')).toBeNull()
  })
  it('each side runs on the environment picked for it', async () => {
    body = '{"a":1}'
    const c = await pairWith('{"a":1}')
    await act(async () => { fireEvent.change(screen.getByLabelText('Old environment'), { target: { value: env.id } }) })
    await waitFor(() => expect(stored().oldEnvId).toBe(env.id))
    expect(stored().newEnvId).toBe(c.newEnvId)
    await compare()
    expect(screen.getByText('No differences.')).toBeTruthy()
  })
})

describe('in the app', () => {
  const start = async () => {
    await db.putSettings({ ...(await db.getSettings()), activeEnvId: env.id })
    render(<App transport={transport} engine={engine} />)
    await screen.findByLabelText('URL')
  }
  const section = (name: string) => fireEvent.click(within(screen.getByRole('tablist', { name: 'Library sections' })).getByRole('tab', { name }))

  it('Compare with… opens a comparison with the request on the old side', async () => {
    await start()
    await act(async () => { fireEvent.click(screen.getAllByRole('menuitem', { name: 'Compare with…' })[0]) })
    const view = await screen.findByRole('region', { name: 'Comparison User compared' })
    expect((within(view).getByLabelText('Old side') as HTMLSelectElement).value).toBe(`request:${user.id}`)
    expect((within(view).getByLabelText('New side') as HTMLSelectElement).value).toBe('')
    expect((within(view).getByLabelText('Old environment') as HTMLSelectElement).value).toBe(env.id)
    expect((within(view).getByLabelText('New environment') as HTMLSelectElement).value).toBe(env.id)
    expect(within(view).getByRole('button', { name: 'Compare' })).toHaveProperty('disabled', true)
  })
  it('Comparisons tab lists, renames, duplicates and deletes', async () => {
    await db.putComparison(newComparison('Migration'))
    await start()
    section('Comparisons')
    const list = () => [...document.querySelectorAll('aside[aria-label="Library"] .tree .rowName')].map((e) => e.textContent)
    await waitFor(() => expect(list()).toEqual(['Migration']))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    const field = screen.getByLabelText('Rename Migration')
    fireEvent.change(field, { target: { value: 'Users v2' } })
    await act(async () => { fireEvent.keyDown(field, { key: 'Enter' }) })
    await waitFor(() => expect(list()).toEqual(['Users v2']))
    await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'Duplicate' })) })
    await waitFor(() => expect(list()).toEqual(['Users v2', 'Users v2 copy']))
    expect(screen.getByRole('region', { name: 'Comparison Users v2 copy' })).toBeTruthy()
    await act(async () => { fireEvent.click(within(screen.getByLabelText('More for Users v2 copy').closest('details')!).getByRole('menuitem', { name: 'Delete' })) })
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('Delete comparison “Users v2 copy”?')
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' })) })
    await waitFor(() => expect(list()).toEqual(['Users v2']))
  })
})
