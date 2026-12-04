/** MCP pane: a result belongs to the tab it came from (Windows round 2: results stayed visible under the next tab). */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { App } from '../src/ui/App'
import { resetForTests } from '../src/core/db'
import type { HttpResponse, PreparedRequest } from '../src/core/types'
import type { SendOptions, Transport } from '../src/core/transport'

/** An open MCP server over Streamable HTTP with one tool, one resource and one prompt. */
class Server implements Transport {
  readonly label = 'fake'; readonly unrestricted = false
  async send(p: PreparedRequest, _o: SendOptions): Promise<HttpResponse> {
    const reply = (status: number, body: string): HttpResponse => ({ status, statusText: '', headers: [['content-type', 'application/json']], body, binary: false, size: body.length, timeMs: 1 })
    const msg = JSON.parse(String(p.body))
    if (msg.id === undefined) return reply(202, '')
    const text = (t: string) => ({ content: [{ type: 'text', text: t }] })
    const result = msg.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {}, prompts: {} }, serverInfo: { name: 'Open server', version: '1' } }
      : msg.method === 'tools/list' ? { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }
      : msg.method === 'resources/list' ? { resources: [{ uri: 'mem://notes', name: 'notes' }] }
      : msg.method === 'prompts/list' ? { prompts: [{ name: 'greet' }] }
      : msg.method === 'tools/call' ? text('tool said hi')
      : msg.method === 'resources/read' ? { contents: [{ uri: 'mem://notes', text: 'resource text' }] }
      : msg.method === 'prompts/get' ? { messages: [{ role: 'user', content: { type: 'text', text: 'prompt text' } }] } : {}
    return reply(200, JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
  }
}

beforeEach(async () => { await resetForTests() })
afterEach(() => cleanup())

describe('MCP pane results', () => {
  it('stay with the tab they came from', async () => {
    render(<App transport={new Server()} />)
    fireEvent.change(await screen.findByLabelText('Protocol', undefined, { timeout: 5000 }), { target: { value: 'mcp' } })
    fireEvent.change(await screen.findByLabelText('URL'), { target: { value: 'https://mcp.test/mcp' } })
    const pane = screen.getByRole('region', { name: 'MCP' })
    await act(async () => { fireEvent.click(within(pane).getByRole('button', { name: 'Connect' })) })
    await within(pane).findByText('Open server')
    const tab = (name: RegExp) => fireEvent.click(within(within(pane).getByRole('tablist', { name: 'MCP' })).getByRole('tab', { name }))
    const shown = () => within(pane).queryByLabelText('Result')?.textContent ?? ''

    fireEvent.click(await within(pane).findByRole('button', { name: /^echo/ }))
    const call = await within(pane).findByRole('button', { name: 'Call tool' })
    await act(async () => { fireEvent.click(call) })
    await within(pane).findByText('tool said hi')

    tab(/^Resources/)
    expect(shown()).not.toMatch(/tool said hi/)
    await act(async () => { fireEvent.click(within(pane).getByRole('button', { name: /notes/ })) })
    await within(pane).findByText('resource text')

    tab(/^Prompts/)
    expect(shown()).not.toMatch(/tool said hi|resource text/)
    await act(async () => { fireEvent.click(within(pane).getByRole('button', { name: 'Get' })) })
    await within(pane).findByText('prompt text')

    // Going back shows that tab's own last result.
    tab(/^Tools/)
    expect(shown()).toMatch(/tool said hi/)
    expect(shown()).not.toMatch(/prompt text/)
    tab(/^Messages/)
    expect(shown()).toBe('')
  }, 20_000)
})
