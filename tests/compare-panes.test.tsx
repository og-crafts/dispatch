/** The payload panes on large payloads: each body is parsed once, not once per marked line. */
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { ComparePanes, printLines } from '../src/ui/ComparePanes'
import { browserJar } from '../src/core/browserPipeline'
import { CookieTransport } from '../src/core/transport'
import { CookieJar } from '../src/core/cookies'
import { newEnvironment } from '../src/core/types'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

it('selecting another difference does not parse the payloads again per mark', () => {
  const items = (v: number) => JSON.stringify({ items: Array.from({ length: 300 }, (_, i) => ({ id: i, v: v + i })) })
  const oldBody = items(0), newBody = items(1)
  const marks = Array.from({ length: 300 }, (_, i) => `items[id=${i}].v`)
  // New arrays every time, as a parent that builds them inline passes them.
  const props = (sel: string) => ({ oldBody, newBody, oldMarked: [...marks], newMarked: [...marks], selected: { old: sel, new: sel } })
  const view = render(<ComparePanes {...props('items[id=1].v')} />)
  expect(view.container.querySelectorAll('.paneLine.del').length).toBe(300)
  const spy = vi.spyOn(JSON, 'parse')
  view.rerender(<ComparePanes {...props('items[id=250].v')} />)
  expect(spy.mock.calls.length).toBeLessThanOrEqual(2)
  const current = [...view.container.querySelectorAll('[aria-current="true"]')].map((e) => e.textContent!.trim())
  expect(current).toEqual(['"v": 250', '"v": 251'])
})

it('a browser login in a comparison keeps its cookies in its side’s jar (CLI and app)', () => {
  const jars = new Map<string, CookieJar>()
  const t = new CookieTransport({ label: 'x', unrestricted: true, send: async () => { throw new Error('unused') } }, (k) => { const key = k ?? ''; if (!jars.has(key)) jars.set(key, new CookieJar()); return jars.get(key)! })
  const env = newEnvironment('Legacy')
  const jar = browserJar(t)
  expect(jar({ environment: env, collection: null, folders: [], globals: [], sideJar: 'compare:r:old' })).toBe(jars.get('compare:r:old'))
  expect(jar({ environment: env, collection: null, folders: [], globals: [] })).toBe(jars.get(env.id))
})

it('a payload longer than the pane shows says so on its last line', () => {
  const big = JSON.stringify(Array.from({ length: 30000 }, (_, i) => i))
  const lines = printLines(big)
  expect(lines.at(-1)!.text).toMatch(/^… only the first 20 000 lines are shown$/)
  const plain = printLines(Array.from({ length: 25000 }, () => 'x').join('\n'))
  expect(plain.at(-1)!.text).toMatch(/only the first 20 000 lines are shown/)
  expect(printLines('{"a":1}').at(-1)!.text).toBe('}')
})
