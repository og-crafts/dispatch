/** MCP servers that take a fixed token: the Auth tab is reachable from the MCP pane, and a 401 says what to do (Windows round 2). */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { App } from '../src/ui/App'
import * as db from '../src/core/db'
import { newCollection, newRequest } from '../src/core/types'
import type { HttpResponse, PreparedRequest } from '../src/core/types'
import type { SendOptions, Transport } from '../src/core/transport'

/** An MCP server over Streamable HTTP that only takes "Bearer good", and offers no OAuth sign-in. */
class TokenServer implements Transport {
  readonly label = 'fake'
  constructor(readonly unrestricted = false) {}
  auths: (string | undefined)[] = []
  async send(p: PreparedRequest, _o: SendOptions): Promise<HttpResponse> {
    const auth = p.headers.find(([k]) => k.toLowerCase() === 'authorization')?.[1]
    this.auths.push(auth)
    const reply = (status: number, body: string, headers: [string, string][] = []): HttpResponse => ({ status, statusText: '', headers, body, binary: false, size: body.length, timeMs: 1 })
    if (auth !== 'Bearer good') return reply(401, 'missing or wrong token')
    const msg = JSON.parse(String(p.body))
    if (msg.id === undefined) return reply(202, '')
    const result = msg.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'Token server', version: '1' } }
      : msg.method === 'tools/list' ? { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }
      : msg.method === 'resources/list' ? { resources: [] } : msg.method === 'prompts/list' ? { prompts: [] } : {}
    return reply(200, JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }), [['content-type', 'application/json']])
  }
}

beforeEach(async () => { await db.resetForTests() })
afterEach(() => cleanup())

async function mcpRequest(t: Transport) {
  render(<App transport={t} />)
  fireEvent.change(await screen.findByLabelText('Protocol', undefined, { timeout: 5000 }), { target: { value: 'mcp' } })
  fireEvent.change(await screen.findByLabelText('URL'), { target: { value: 'https://mcp.test/mcp' } })
  return screen.getByRole('region', { name: 'MCP' })
}

describe('an MCP server with a fixed token', () => {
  it('can be given the token from the MCP pane, and a 401 offers both ways in', async () => {
    const t = new TokenServer()
    const pane = await mcpRequest(t)
    await act(async () => { fireEvent.click(within(pane).getByRole('button', { name: 'Connect' })) })
    const status = await within(pane).findByRole('status')
    expect(status.textContent).toMatch(/needs you to sign in/)
    expect(status.textContent).toMatch(/fixed token.*Headers and auth/)

    // The request's auth is right there, without switching the protocol to HTTP.
    const box = within(pane).getByText('Headers and auth').closest('details')!
    expect(box.open).toBe(true)
    fireEvent.change(within(box).getByLabelText('Auth type'), { target: { value: 'bearer' } })
    fireEvent.change(within(box).getByLabelText('Token'), { target: { value: 'good' } })
    await act(async () => { fireEvent.click(within(pane).getByRole('button', { name: 'Connect' })) })
    await within(pane).findByText('Token server')
    expect(t.auths.at(-1)).toBe('Bearer good')
    expect(within(pane).queryByRole('status')).toBeNull()
  }, 20_000)

  it('says the token was refused, instead of asking to sign in, when one was sent', async () => {
    const t = new TokenServer()
    const pane = await mcpRequest(t)
    const box = within(pane).getByText('Headers and auth').closest('details')!
    fireEvent.change(within(box).getByLabelText('Auth type'), { target: { value: 'bearer' } })
    fireEvent.change(within(box).getByLabelText('Token'), { target: { value: 'stale' } })
    await act(async () => { fireEvent.click(within(pane).getByRole('button', { name: 'Connect' })) })
    const status = await within(pane).findByRole('status')
    expect(t.auths.at(-1)).toBe('Bearer stale')
    expect(status.textContent).toMatch(/refused the token/)
    expect(status.textContent).not.toMatch(/needs you to sign in/)
  }, 20_000)

  it('adds headers from the MCP pane', async () => {
    const t = new TokenServer()
    const pane = await mcpRequest(t)
    const box = within(pane).getByText('Headers and auth').closest('details')!
    fireEvent.change(within(box).getByLabelText('Headers Header 1'), { target: { value: 'Authorization' } })
    fireEvent.change(within(box).getByLabelText('Headers Value 1'), { target: { value: 'Bearer good' } })
    await act(async () => { fireEvent.click(within(pane).getByRole('button', { name: 'Connect' })) })
    await within(pane).findByText('Token server')
  }, 20_000)

  it('on the desktop, a refused token says how to sign in instead, without offering a sign-in that would send it again', async () => {
    const t = new TokenServer(true)
    const pane = await mcpRequest(t)
    const box = within(pane).getByText('Headers and auth').closest('details')!
    fireEvent.change(within(box).getByLabelText('Auth type'), { target: { value: 'bearer' } })
    fireEvent.change(within(box).getByLabelText('Token'), { target: { value: 'stale' } })
    await act(async () => { fireEvent.click(within(pane).getByRole('button', { name: 'Connect' })) })
    const status = await within(pane).findByRole('status')
    expect(status.textContent).toMatch(/refused the token from Headers and auth/)
    expect(status.textContent).toMatch(/No auth.*sign in/)
    expect(within(status).queryByRole('button', { name: 'Sign in' })).toBeNull()
    // The toast doesn't echo what the server answered (it could reflect the token).
    expect(screen.queryByText(/missing or wrong token/)).toBeNull()
    // Changing the token clears the old verdict.
    fireEvent.change(within(box).getByLabelText('Token'), { target: { value: 'other' } })
    expect(within(pane).queryByRole('status')).toBeNull()
  }, 20_000)

  it('shows and names a token inherited from the collection', async () => {
    const shop = { ...newCollection('Shop'), auth: { ...newCollection('x').auth, kind: 'bearer' as const, token: 'stale' } }
    await db.putCollection(shop)
    await db.putRequest(newRequest({ name: 'Tools', url: 'https://mcp.test/mcp', protocol: 'mcp', collectionId: shop.id }))
    const t = new TokenServer()
    render(<App transport={t} />)
    fireEvent.click(await screen.findByRole('button', { name: /Tools/ }, { timeout: 5000 }))
    const pane = await screen.findByRole('region', { name: 'MCP' })
    const box = within(pane).getByText('Headers and auth').closest('details')!
    expect(box.open).toBe(true) // an inherited token is sent, so it isn't hidden
    expect(box.textContent).toMatch(/Uses Shop’s auth/)
    await act(async () => { fireEvent.click(within(pane).getByRole('button', { name: 'Connect' })) })
    const status = await within(pane).findByRole('status')
    expect(t.auths.at(-1)).toBe('Bearer stale')
    expect(status.textContent).toMatch(/refused the token inherited from “Shop”/)
  }, 20_000)

  it('offers only the auth types an MCP connection applies', async () => {
    const pane = await mcpRequest(new TokenServer())
    const box = within(pane).getByText('Headers and auth').closest('details')!
    const kinds = [...(within(box).getByLabelText('Auth type') as HTMLSelectElement).options].map((o) => o.value)
    expect(kinds).toEqual(['inherit', 'none', 'basic', 'bearer', 'apikey'])
  }, 20_000)
})
