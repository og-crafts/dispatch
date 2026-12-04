/** Importing a backup into the workspace it came from doesn't duplicate everything (Windows round 2). */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { App } from '../src/ui/App'
import * as db from '../src/core/db'
import { exportWorkspace } from '../src/core/backup'
import { newCollection, newEnvironment, newRequest } from '../src/core/types'
import { newFlow } from '../src/core/flows'

const transport = { label: 'Fake', unrestricted: true, send: async () => ({ status: 200, statusText: 'OK', headers: [], body: '{}', binary: false, size: 2, timeMs: 1 }) }
beforeEach(async () => { await db.resetForTests(); localStorage.clear() })
afterEach(() => cleanup())

it('skips what you already have and offers copies', async () => {
  const shop = newCollection('Shop')
  const items = newRequest({ name: 'Items', url: 'https://s.test/items', collectionId: shop.id })
  const env = newEnvironment('Staging'), flow = newFlow('Smoke')
  await db.putCollection(shop); await db.putRequest(items); await db.putEnvironment(env); await db.putFlow(flow)
  const backup = exportWorkspace({ collections: [shop], folders: [], requests: [items], environments: [env], flows: [flow] })
  render(<App transport={transport} />)
  await screen.findByLabelText('URL'); await screen.findByTitle('Shop')
  const file = new File([backup], 'backup.json', { type: 'application/json' })
  await act(async () => { fireEvent.change(document.querySelector('input[aria-label="Import file"]')!, { target: { files: [file] } }) })
  expect(await screen.findByText('Nothing new: skipped 1 collection, 1 environment and 1 flow you already have.')).toBeTruthy()
  expect((await db.listCollections()).map((c) => c.name)).toEqual(['Shop'])
  expect(await db.listRequests()).toHaveLength(1)
  expect(await db.listFlows()).toHaveLength(1)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Import copies' })) })
  expect(await screen.findByText('Imported copies: 1 collection, 1 request, 1 environment, 1 flow.')).toBeTruthy()
  await waitFor(async () => expect((await db.listCollections()).map((c) => c.name)).toEqual(['Shop', 'Shop']))
  expect(await db.listRequests()).toHaveLength(2)
  expect(await db.listEnvironments()).toHaveLength(2)
  expect(await db.listFlows()).toHaveLength(2)
}, 20_000)
