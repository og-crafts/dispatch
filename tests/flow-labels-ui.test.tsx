/** The flow side panel's "Then go to" selects number blocks that share a name (Windows round 2). */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { App } from '../src/ui/App'
import * as db from '../src/core/db'
import { newFlow, newNode } from '../src/core/flows'

const transport = { label: 'Fake', unrestricted: true, send: async () => ({ status: 200, statusText: 'OK', headers: [], body: '{}', binary: false, size: 2, timeMs: 1 }) }
beforeEach(async () => { await db.resetForTests(); localStorage.clear() })
afterEach(() => cleanup())

it('shows "End (1)" and "End (2)" for two blocks named End', async () => {
  const f = newFlow('Two ends')
  const a = newNode('end', 400, 60), b = newNode('end', 400, 260)
  f.nodes.push(a, b)
  await db.putFlow(f)
  render(<App transport={transport} />)
  await screen.findByLabelText('URL')
  const side = within(screen.getByRole('complementary', { name: 'Library' }))
  fireEvent.click(side.getByRole('tab', { name: 'Flows' }))
  fireEvent.click(await side.findByText('Two ends', { selector: '.rowName, .rowTitle' }))
  const view = await screen.findByRole('region', { name: 'Flow Two ends' })
  fireEvent.click(within(view).getByRole('button', { name: /^Start/ }))
  const select = (await within(view).findAllByRole('combobox')).find((s) => /^On “/.test(s.getAttribute('aria-label') ?? ''))!
  const labels = [...(select as HTMLSelectElement).options].map((o) => o.textContent)
  expect(labels).toContain('End (1)')
  expect(labels).toContain('End (2)')
  expect(labels.filter((l) => l === 'End')).toEqual([])
}, 20_000)
