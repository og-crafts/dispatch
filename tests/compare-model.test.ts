import { describe, expect, test } from 'vitest'
import { acceptFrom, ignoreInstead, newComparison, normalizeComparison, orphanRules, pairKeyOf, planPairs, scopeProblem, secretHits, type Comparison } from '../src/core/compare'
import { DEFAULT_HEADER_IGNORES, type Classified } from '../src/core/jsonDiff'
import { newCollection, newFolder, newRequest } from '../src/core/types'

function world() {
  const col = newCollection('Shop')
  const f = { ...newFolder(col.id, 'F'), sort: 2 }
  const a = newRequest({ name: 'A', collectionId: col.id, sort: 1 })
  const b = newRequest({ name: 'B', collectionId: col.id, folderId: f.id, sort: 1 })
  const c = newRequest({ name: 'C', collectionId: col.id, sort: 3 })
  const ws = newRequest({ name: 'Socket', protocol: 'ws', collectionId: col.id, sort: 4 })
  const b2 = newRequest({ name: 'B2', collectionId: null })
  const out = newRequest({ name: 'Out', collectionId: null })
  return { col, f, a, b, c, ws, b2, out, w: { collections: [col], folders: [f], requests: [a, b, c, ws, b2, out] } }
}

describe('newComparison', () => {
  test('starts with the default header ignores for every pair, writes off', () => {
    const c = newComparison('Migration')
    expect(c.allowWrites).toBe(false)
    expect(c.rules.filter((r) => r.kind === 'ignore' && r.pairKey === null).map((r) => (r as { path: string }).path)).toEqual(DEFAULT_HEADER_IGNORES)
  })
})

describe('planPairs', () => {
  test('scope in collection order, explicit pair replaces the implicit one, setup marked', () => {
    const { col, a, b, c: third, b2, w } = world()
    const c = newComparison('M', { scope: { collectionId: col.id, folderId: null }, pairs: [{ id: 'p1', old: { kind: 'request', requestId: b.id }, new: { kind: 'request', requestId: b2.id } }], setup: [a.id] })
    const plan = planPairs(c, w)
    expect(plan.map((x) => x.key)).toEqual([pairKeyOf(a.id), 'p1', pairKeyOf(third.id)])
    expect(plan.map((x) => x.name)).toEqual(['A', 'B', 'C'])
    expect(plan[0]).toMatchObject({ setup: true, explicit: false, old: { kind: 'request', requestId: a.id }, new: { kind: 'request', requestId: a.id } })
    expect(plan[1]).toMatchObject({ setup: false, explicit: true, new: { kind: 'request', requestId: b2.id } })
    expect(plan[1].path).toBe('Shop / F')
  })
  test('explicit pairs outside scope are appended; null scope gives only explicit pairs', () => {
    const { col, f, b, out, b2, w } = world()
    const pair = { id: 'p2', old: { kind: 'request' as const, requestId: out.id }, new: { kind: 'request' as const, requestId: b2.id } }
    expect(planPairs(newComparison('M', { scope: { collectionId: col.id, folderId: f.id }, pairs: [pair] }), w).map((x) => x.key)).toEqual([pairKeyOf(b.id), 'p2'])
    expect(planPairs(newComparison('M', { pairs: [pair] }), w).map((x) => x.key)).toEqual(['p2'])
  })
  test('a deleted folder runs nothing from the scope (not the whole collection), and says why', () => {
    const { col, f, w } = world()
    const gone = newComparison('M', { scope: { collectionId: col.id, folderId: 'deleted-folder' } })
    expect(planPairs(gone, w)).toEqual([])
    expect(scopeProblem(gone, w)).toBe('The folder this comparison runs was deleted. Pick another one in Settings.')
    expect(scopeProblem(newComparison('M', { scope: { collectionId: 'deleted', folderId: null } }), w)).toBe('The collection this comparison runs was deleted. Pick another one in Settings.')
    expect(scopeProblem(newComparison('M', { scope: { collectionId: col.id, folderId: f.id } }), w)).toBeNull()
    expect(scopeProblem(newComparison('M'), w)).toBeNull()
  })
  test('skips non-HTTP protocols', () => {
    const { col, w } = world()
    expect(planPairs(newComparison('M', { scope: { collectionId: col.id, folderId: null } }), w).map((x) => x.name)).not.toContain('Socket')
  })
  test('a pair side that is not a request is named after the other side', () => {
    const { a, w } = world()
    const c = newComparison('M', { pairs: [{ id: 'p', old: { kind: 'request', requestId: a.id }, new: { kind: 'payload', status: 200, headers: [], body: '{}' } }] })
    expect(planPairs(c, w)[0].name).toBe('A')
  })
})

test('orphanRules: rules of a pair that no longer exists', () => {
  const { col, a, w } = world()
  const c = newComparison('M', { scope: { collectionId: col.id, folderId: null } })
  c.rules.push({ id: 'gone', pairKey: 'req:gone', kind: 'ignore', path: 'x' }, { id: 'here', pairKey: pairKeyOf(a.id), kind: 'ignore', path: 'y' })
  expect(orphanRules(c, planPairs(c, w)).map((r) => r.id)).toEqual(['gone'])
})

describe('secrets', () => {
  const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXZhbHVl'
  test('secretHits finds secret-named payload fields and tokens in accepted values', () => {
    const c = newComparison('M', { pairs: [{ id: 'p', old: { kind: 'request', requestId: 'r' }, new: { kind: 'payload', status: 200, headers: [], body: '{"user":{"apiKey":"k1"},"n":1}' } }] })
    expect(secretHits(c)).toEqual([{ where: 'payload', pairKey: 'p', path: 'user.apiKey' }])
    c.rules.push({ id: 'a', pairKey: 'p', kind: 'accept', accept: { change: 'changed', path: 'session', from: 'x', to: JWT } })
    expect(secretHits(c).map((h) => `${h.where}:${h.path}`)).toEqual(['payload:user.apiKey', 'accepted:session'])
    const plain = newComparison('M', { pairs: [{ id: 'p', old: { kind: 'request', requestId: 'r' }, new: { kind: 'payload', status: 200, headers: [], body: '{"n":1}' } }] })
    expect(secretHits(plain)).toEqual([])
  })
  test('ignoreInstead removes the value and adds an ignore rule', () => {
    const c = newComparison('M', { pairs: [{ id: 'p', old: { kind: 'request', requestId: 'r' }, new: { kind: 'payload', status: 200, headers: [], body: '{"user":{"apiKey":"k1"},"n":1}' } }] })
    const after = ignoreInstead(c, secretHits(c)[0])
    expect(secretHits(after)).toEqual([])
    expect(JSON.stringify(after.pairs)).not.toContain('k1')
    expect(after.rules).toContainEqual(expect.objectContaining({ kind: 'ignore', path: 'user.apiKey', pairKey: 'p' }))
    expect(c.pairs[0].new).toMatchObject({ body: expect.stringContaining('k1') }) // the original is untouched
  })
  test('ignoreInstead on an accepted value drops that rule', () => {
    const c = newComparison('M')
    c.rules.push({ id: 'a', pairKey: 'p', kind: 'accept', accept: { change: 'changed', path: 'session', from: 'x', to: JWT } })
    const after = ignoreInstead(c, secretHits(c)[0])
    expect(after.rules.find((r) => r.id === 'a')).toBeUndefined()
    expect(after.rules).toContainEqual(expect.objectContaining({ kind: 'ignore', path: 'session', pairKey: 'p' }))
  })
})

describe('acceptFrom', () => {
  const row = (d: Partial<Classified>): Classified => ({ path: 'x', kind: 'changed', state: 'new', ...d })
  test('builds the rule the row needs', () => {
    expect(acceptFrom(row({ path: 'roles[0]', old: 'admin', new: 'ADMIN' }), 'p')).toMatchObject({ pairKey: 'p', kind: 'accept', accept: { change: 'changed', path: 'roles[0]', from: 'admin', to: 'ADMIN' } })
    expect(acceptFrom(row({ path: 'roles[0]', old: 'admin', new: 'ADMIN' }), 'p', 'items')).toMatchObject({ accept: { change: 'changed', path: 'roles[*]', any: true } })
    expect(acceptFrom(row({ kind: 'type', path: 'id', old: 42, new: '42' }), null)).toMatchObject({ pairKey: null, accept: { change: 'type', path: 'id', from: 'number', to: 'string' } })
    expect(acceptFrom(row({ kind: 'renamed', path: 'userId', to: 'accountId', old: 1, new: 1 }), 'p')).toMatchObject({ accept: { change: 'renamed', path: 'userId', to: 'accountId' } })
    expect(acceptFrom(row({ kind: 'removed', path: 'items[id=4].zip' }), 'p', 'items')).toMatchObject({ accept: { change: 'removed', path: 'items[*].zip' } })
    expect(acceptFrom(row({ kind: 'body', path: '$body' }), 'p')).toMatchObject({ accept: { change: 'changed', path: '$body', any: true } })
  })
})

test('normalizeComparison drops rules and pairs it cannot use (a hand-edited file)', () => {
  const c = normalizeComparison({ id: 'c', rules: [
    { id: 'ok', pairKey: null, kind: 'ignore', path: 'a' },
    { id: 'bad-path', pairKey: null, kind: 'ignore', path: '["a' },
    { id: 'no-path', pairKey: null, kind: 'ignore' },
    { id: 'acc', pairKey: 'p', kind: 'accept', accept: { change: 'changed', path: 'x', from: 1, to: 2 } },
    { id: 'acc-bad', pairKey: 'p', kind: 'accept', accept: { change: 'nope', path: 'x' } },
    { id: 'key', pairKey: null, kind: 'arrayKey', path: 'items', key: 'id' },
    { id: 'key-bad', pairKey: null, kind: 'arrayKey', path: 'items' },
    'junk', null,
  ] as never, pairs: [
    { id: 'p', old: { kind: 'request', requestId: 'r' }, new: { kind: 'payload', status: 200, headers: [], body: '{}' } },
    { id: 'q', old: { kind: 'request', requestId: 'r' } },
    { id: 'z', old: { kind: 'weird' }, new: { kind: 'request', requestId: 'r' } },
  ] as never })
  expect(c.rules.map((r) => r.id)).toEqual(['ok', 'acc', 'key'])
  expect(c.pairs.map((p) => p.id)).toEqual(['p'])
})

test('normalizeComparison keeps broken headers, setup ids and scope out (they would crash a run or an import)', () => {
  const c = normalizeComparison({ id: 'c', setup: [null, 'r1', 3] as unknown as string[], scope: { collectionId: 5 } as unknown as Comparison['scope'],
    pairs: [{ id: 'p', old: { kind: 'payload', status: 200, headers: [null], body: '{}' }, new: { kind: 'request', requestId: 'r' } }] as unknown as Comparison['pairs'] })
  expect(c.setup).toEqual(['r1'])
  expect(c.scope).toBeNull()
  expect(c.pairs).toEqual([])
  expect(normalizeComparison({ id: 'd', scope: { collectionId: 'col', folderId: null } }).scope).toEqual({ collectionId: 'col', folderId: null })
})

test('an accepted rename without a target is kept as a removal, not dropped on the next load', () => {
  const r = acceptFrom({ path: 'a', kind: 'renamed', state: 'new' } as Classified, null)
  const c = normalizeComparison({ id: 'c', rules: [r] })
  expect(c.rules).toHaveLength(1)
  expect(c.rules[0]).toMatchObject({ kind: 'accept', accept: { change: 'removed', path: 'a' } })
})
