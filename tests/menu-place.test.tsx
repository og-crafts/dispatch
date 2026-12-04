/** A ⋯ menu stays inside the window: it opens upward when there is more room above, and scrolls when it is taller than the room (Windows round 2: the collection menu was taller than the sidebar). */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { App } from '../src/ui/App'
import * as db from '../src/core/db'
import { newCollection } from '../src/core/types'
import { menuPlace } from '../src/ui/menus'

const view = { width: 1000, height: 600 }
const at = (top: number) => ({ top, bottom: top + 24, left: 200, right: 230 })

describe('menuPlace', () => {
  it('opens below when it fits', () => {
    expect(menuPlace(at(100), { left: 60, height: 300 }, view)).toEqual({ top: 128, left: 60, maxHeight: 464 })
  })
  it('opens upward when it does not fit below and there is more room above', () => {
    expect(menuPlace(at(450), { left: 60, height: 300 }, view)).toEqual({ top: 146, left: 60, maxHeight: 438 })
  })
  it('caps the height to the room it has, so it scrolls instead of running off', () => {
    const p = menuPlace(at(320), { left: 60, height: 900 }, view)
    expect(p.maxHeight).toBe(308)
    expect(p.top).toBe(8)
  })
  it('keeps it inside the window sideways', () => {
    expect(menuPlace(at(100), { left: -40, height: 100 }, view).left).toBe(8)
  })
})

const transport = { label: 'Fake', unrestricted: true, send: async () => ({ status: 200, statusText: 'OK', headers: [], body: '{}', binary: false, size: 2, timeMs: 1 }) }
beforeEach(async () => { await db.resetForTests(); localStorage.clear() })
afterEach(() => cleanup())

it('places an opened collection menu in the window, and lets go of it when it closes', async () => {
  await db.putCollection(newCollection('Shop'))
  render(<App transport={transport} />)
  await screen.findByTitle('Shop')
  const d = screen.getByLabelText('More for Shop').closest('details')!
  const list = d.querySelector<HTMLElement>('.menuList')!
  await act(async () => { d.open = true; d.dispatchEvent(new Event('toggle')) })
  expect(list.style.position).toBe('fixed')
  expect(list.style.maxHeight).toMatch(/px$/)
  await act(async () => { d.open = false; d.dispatchEvent(new Event('toggle')) })
  expect(list.style.position).toBe('')
  // Scrolling the library closes it (a fixed menu would float away from its row).
  await act(async () => { d.open = true; d.dispatchEvent(new Event('toggle')) })
  await act(async () => { d.closest('aside')!.querySelector('ul, .tree')!.dispatchEvent(new Event('scroll')) })
  expect(d.open).toBe(false)
}, 20_000)
