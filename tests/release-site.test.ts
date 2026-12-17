import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
// @ts-expect-error plain .mjs script without types
import { bumpAppsJson, formatReleaseJson, releaseJson } from '../scripts/release-site.mjs'

// The GitHub API's view of the published v0.3.0 and the site/release.json committed for it by hand (0403b5b).
const rel = JSON.parse(readFileSync('tests/fixtures/release-0.3.0-assets.json', 'utf8'))
const expected = readFileSync('tests/fixtures/release-0.3.0.json', 'utf8')

describe('release-site script', () => {
  it('rebuilds the 0.3.0 site/release.json byte for byte from the release', () => {
    expect(formatReleaseJson(releaseJson('0.3.0', rel.publishedAt.slice(0, 10), rel.assets))).toBe(expected)
  })
  it('refuses a release with an installer or a checksum missing', () => {
    const noDmg = rel.assets.filter((a: { name: string }) => !a.name.endsWith('.dmg'))
    expect(() => releaseJson('0.3.0', '2026-11-26', noDmg)).toThrow('universal.dmg')
    const noDigest = rel.assets.map((a: { name: string }) => (a.name.endsWith('.msi') ? { ...a, digest: null } : a))
    expect(() => releaseJson('0.3.0', '2026-11-26', noDigest)).toThrow('SHA-256')
  })
  it("changes only Dispatch's version in apps.json", () => {
    const apps = '{\n "apps": [\n  {\n   "id": "dispatch",\n   "version": "0.3.0",\n   "x": 1\n  },\n  {\n   "id": "linehouse",\n   "version": "0.1.0"\n  }\n ]\n}\n'
    expect(bumpAppsJson(apps, '0.4.0')).toBe(apps.replace('"version": "0.3.0"', '"version": "0.4.0"'))
    expect(() => bumpAppsJson('{"apps": []}', '0.4.0')).toThrow('dispatch')
  })
})
