/** A short-lived MCP token isn't refreshed before every request (Windows round 2: a 60-second token was). */
import { describe, expect, it } from 'vitest'
import { type McpSignIn, expiring } from '../src/core/mcpAuth'

const T0 = 1_000_000_000
const tok = (lifetime: number, extra: Partial<McpSignIn> = {}) => ({ expiresAt: T0 + lifetime, issuedAt: T0, signedInAt: T0, ...extra }) as McpSignIn

describe('expiring', () => {
  it('lets a 60-second token be used for most of its life', () => {
    expect(expiring(tok(60_000), T0)).toBe(false)
    expect(expiring(tok(60_000), T0 + 40_000)).toBe(false)
    expect(expiring(tok(60_000), T0 + 46_000)).toBe(true) // the last quarter
  })
  it('still renews an hour-long token a minute early', () => {
    expect(expiring(tok(3_600_000), T0 + 3_530_000)).toBe(false)
    expect(expiring(tok(3_600_000), T0 + 3_541_000)).toBe(true)
  })
  it('a token that has run out is expiring; one without an expiry never is', () => {
    expect(expiring(tok(60_000), T0 + 61_000)).toBe(true)
    expect(expiring({ ...tok(0), expiresAt: 0 }, T0)).toBe(false)
  })
  it('sign-ins saved before issuedAt fall back to a short margin, not a minute', () => {
    const old = tok(60_000, { issuedAt: undefined, signedInAt: T0 - 86_400_000 })
    expect(expiring(old, T0 + 30_000)).toBe(false)
    expect(expiring(old, T0 + 55_000)).toBe(true)
  })
})
