import { describe, expect, it } from 'vitest'
// @ts-expect-error plain .mjs script without types
import { preflight, prBody, prTitle, releaseBranch } from '../scripts/release-pr.mjs'

const entry = { version: '1.2.3', date: '2026-12-07', title: 'A title.', changes: ['**One:** first', '`two` second'] }
const ready = { version: '1.2.3', branch: 'release/1.2.3', dirty: false, topEntry: entry }

describe('release-pr script', () => {
  it('names the branch and the pull request after the version', () => {
    expect(releaseBranch('1.2.3')).toBe('release/1.2.3')
    expect(prTitle('1.2.3')).toBe('Release 1.2.3')
  })
  it('is ready only on the release branch, clean, with a matching changelog entry', () => {
    expect(preflight(ready)).toEqual([])
    expect(preflight({ ...ready, branch: 'main' })[0]).toContain('expected "release/1.2.3"')
    expect(preflight({ ...ready, dirty: true })[0]).toContain('uncommitted')
    expect(preflight({ ...ready, topEntry: { ...entry, version: '1.2.2' } })[0]).toContain('expected 1.2.3')
    expect(preflight({ ...ready, topEntry: undefined })[0]).toContain('missing')
    expect(preflight({ ...ready, version: '1.2.3-rc.1', branch: 'release/1.2.3-rc.1' })[0]).toContain('plain X.Y.Z')
  })
  it('writes the pull request text from the changelog entry, plus an optional note', () => {
    const body = prBody(entry)
    expect(body).toContain('**A title.**')
    expect(body).toContain('- **One:** first\n- `two` second')
    expect(body).toContain('tag `v1.2.3`')
    expect(prBody(entry, 'Extra line').trimEnd().endsWith('Extra line')).toBe(true)
  })
})
