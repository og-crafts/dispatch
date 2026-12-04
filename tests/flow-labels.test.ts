/** Flow selects tell blocks apart (Windows round 2: two blocks named "End" looked the same, "Browser login: Browser login"). */
import { describe, expect, it } from 'vitest'
import { blockNames, requestOptionLabel } from '../src/core/flows'

const n = (id: string, label: string, x = 0, y = 0) => ({ id, label, x, y })

describe('block names in selects', () => {
  it('keep unique names and number repeated ones in canvas order', () => {
    const names = blockNames([n('a', 'Login', 0, 0), n('e2', 'End', 400, 0), n('e1', 'End', 200, 0), n('c', 'Check', 300, 0), n('e3', ' end ', 200, 100)])
    expect(names.get('a')).toBe('Login')
    expect(names.get('c')).toBe('Check')
    expect([names.get('e1'), names.get('e3'), names.get('e2')]).toEqual(['End (1)', 'end (2)', 'End (3)'])
  })
  it('names a block without a name by its place', () => {
    expect(blockNames([n('a', '  ')]).get('a')).toBe('(no name)')
  })
})

describe('request options', () => {
  it('say "browser login" once', () => {
    expect(requestOptionLabel({ name: 'Browser login', protocol: 'browser' })).toBe('Browser login')
    expect(requestOptionLabel({ name: 'Shop sign-in', protocol: 'browser' })).toBe('Shop sign-in (browser login)')
    expect(requestOptionLabel({ name: 'List orders', protocol: 'http' })).toBe('List orders')
  })
})
