import { describe, expect, it, test } from 'vitest'
import { classify, diffPayloads, everyItem, formatPath, inList, isValidPath, MAX_DIFFERENCES, matchPath, parsePath, rulesFor, type Rule, type Segment } from '../src/core/jsonDiff'

const p = (body: unknown, status = 200, headers: [string, string][] = []) => ({ status, headers, body: typeof body === 'string' ? body : JSON.stringify(body) })
const kinds = (a: any, b: any, keys?: Record<string, string>) => diffPayloads(p(a), p(b), keys).differences.map((d) => `${d.kind} ${d.path}`)

describe('diffPayloads', () => {
  test('key order and formatting are not differences', () => {
    expect(diffPayloads({ ...p(''), body: '{"a":1,"b":[1,2]}' }, { ...p(''), body: '{\n  "b": [1, 2],\n  "a": 1\n}' }).differences).toEqual([])
  })
  test('added, removed, changed, type', () => {
    expect(kinds({ a: 1, b: 'x', c: 1, id: 42 }, { a: 2, c: 1, d: true, id: '42' }).sort())
      .toEqual(['added d', 'changed a', 'removed b', 'type id'])
  })
  test('status and headers', () => {
    const r = diffPayloads(p({}, 200, [['X-A', '1']]), p({}, 201, [['x-a', '2']]))
    expect(r.differences.map((d) => d.path)).toEqual(['$status', '$headers.x-a'])
  })
  test('arrays by position, and by key', () => {
    expect(kinds({ items: [{ id: 1 }, { id: 2 }] }, { items: [{ id: 2 }, { id: 1 }] })).toEqual(['changed items[0].id', 'changed items[1].id'])
    expect(kinds({ items: [{ id: 1, n: 'a' }, { id: 2 }] }, { items: [{ id: 2 }, { id: 1, n: 'b' }] }, { items: 'id' })).toEqual(['changed items[id=1].n'])
  })
  test('array by key: items only on one side are added or removed', () => {
    expect(kinds({ items: [{ id: 1 }, { id: 2 }] }, { items: [{ id: 3 }, { id: 1 }] }, { items: 'id' }).sort()).toEqual(['added items[id=3]', 'removed items[id=2]'])
  })
  test('array key fallback', () => {
    const r = diffPayloads(p({ items: [{ id: 1 }, { id: 1 }, {}] }), p({ items: [{ id: 1 }, { id: 1 }, {}] }), { items: 'id' })
    expect(r.differences).toEqual([])
    expect(r.notes[0]).toMatch(/items.*by position/)
  })
  test('path quoting round-trips', () => {
    for (const s of [['a.b', 0, 'x[y]'], ['"q"', 'ü'], [{ key: 'id', value: '4.2' }], ['plain', 'with space']] as Segment[][]) expect(parsePath(formatPath(s))).toEqual(s)
    expect(formatPath(['items', 0, 'name'])).toBe('items[0].name')
  })
  test('mixed json and text', () => {
    const r = diffPayloads(p({ ok: true }), p('<html>Bad gateway</html>', 502))
    expect(r.differences.map((d) => d.path)).toEqual(['$status', '$body'])
    expect(r.differences[1].lines!.some((l) => l.type === 'add')).toBe(true)
  })
  test('a non-object root has the path $', () => {
    expect(kinds([1], [2])).toEqual(['changed [0]'])
    expect(diffPayloads(p(1), p('"1"')).differences.map((d) => `${d.kind} ${d.path}`)).toEqual(['type $'])
  })
  test('caps huge inputs', () => {
    let deep: any = 1; for (let i = 0; i < 200; i++) deep = { n: deep }
    const big = Array.from({ length: 50_000 }, (_, i) => i)
    const r = diffPayloads(p({ deep, big }), p({ deep: { ...deep, m: 1 }, big: big.map((x) => x + 1) }))
    expect(r.differences.length).toBe(MAX_DIFFERENCES)
    expect(r.truncated).toBeGreaterThan(0)
  })
  test('very deep nesting does not overflow', () => {
    const nest = (v: string) => '['.repeat(3_000) + v + ']'.repeat(3_000) // built as text: JSON.stringify itself would overflow
    expect(diffPayloads(p(nest('1')), p(nest('2'))).differences).toHaveLength(1)
  })
})

describe('classify', () => {
  test('ignore, accepted change, beyond accepted is new', () => {
    const a = p({ t: 1, role: 'admin', id: 42 }), b = p({ t: 2, role: 'ADMIN', id: '42' })
    const rules: Rule[] = [
      { id: 'i', pairKey: null, kind: 'ignore', path: 't' },
      { id: 'c', pairKey: 'x', kind: 'accept', accept: { change: 'changed', path: 'role', from: 'admin', to: 'ADMIN' } },
      { id: 'y', pairKey: 'x', kind: 'accept', accept: { change: 'type', path: 'id', from: 'number', to: 'string' } },
    ]
    expect(classify(diffPayloads(a, b), a, b, rulesFor(rules, 'x')).map((d) => `${d.path}:${d.state}`).sort()).toEqual(['id:expected', 'role:expected', 't:ignored'])
    const b2 = p({ t: 2, role: 'OWNER', id: '43' })
    expect(classify(diffPayloads(a, b2), a, b2, rulesFor(rules, 'x')).filter((d) => d.state === 'new').map((d) => d.path).sort()).toEqual(['id', 'role'])
    expect(rulesFor(rules, 'other').map((r) => r.id)).toEqual(['i'])
  })
  test('renames: offered when unique, expected when accepted, new when the value moved', () => {
    const a = p({ userId: 42 }), b = p({ accountId: 42 })
    expect(classify(diffPayloads(a, b), a, b, []).map((d) => `${d.kind} ${d.path}->${d.to}:${d.state}`)).toEqual(['renamed userId->accountId:new'])
    const r: Rule[] = [{ id: 'r', pairKey: null, kind: 'accept', accept: { change: 'renamed', path: 'userId', to: 'accountId' } }]
    expect(classify(diffPayloads(a, b), a, b, r)[0].state).toBe('expected')
    const b2 = p({ accountId: 43 })
    expect(classify(diffPayloads(a, b2), a, b2, r).map((d) => `${d.kind}:${d.state}`)).toEqual(['renamed:new'])
  })
  test('no rename offered when the match is not unique', () => {
    const a = p({ x: 1, y: 1 }), b = p({ z: 1, w: 1 })
    expect(classify(diffPayloads(a, b), a, b, []).map((d) => d.kind).sort()).toEqual(['added', 'added', 'removed', 'removed'])
  })
  test('most specific rule wins', () => {
    const a = p({ items: [{ v: 1 }] }), b = p({ items: [{ v: 2 }] })
    const rules: Rule[] = [
      { id: 'any', pairKey: null, kind: 'accept', accept: { change: 'changed', path: 'items[*].v', any: true } },
      { id: 'exact', pairKey: null, kind: 'accept', accept: { change: 'changed', path: 'items[0].v', from: 1, to: 3 } },
    ]
    expect(classify(diffPayloads(a, b), a, b, rules)[0]).toMatchObject({ state: 'new', ruleId: 'exact' })
    expect(classify(diffPayloads(a, b), a, b, rules.slice(0, 1))[0]).toMatchObject({ state: 'expected', ruleId: 'any' })
  })
  test('an accepted removal does not hide a change at that path', () => {
    const a = p({ zip: '1' }), b = p({ zip: '2' })
    const rules: Rule[] = [{ id: 'r', pairKey: null, kind: 'accept', accept: { change: 'removed', path: 'zip' } }]
    expect(classify(diffPayloads(a, b), a, b, rules)[0].state).toBe('new')
  })
})

test('matchPath', () => {
  expect(matchPath('*.createdAt', 'order.createdAt')).toBe(true)
  expect(matchPath('**.createdAt', 'a.b[3].createdAt')).toBe(true)
  expect(matchPath('**.createdAt', 'createdAt')).toBe(true)
  expect(matchPath('items[*].v', 'items[id=7].v')).toBe(true)
  expect(matchPath('items[*].v', 'items.v')).toBe(false)
  expect(matchPath('$headers.date', '$headers.date')).toBe(true)
  expect(matchPath('t', 't.u')).toBe(false)
})

test('a malformed path never throws, and isValidPath says which paths can be read', () => {
  const pay = (body: string) => ({ status: 200, headers: [] as [string, string][], body })
  expect(matchPath('["data.items', 'x')).toBe(false)
  expect(() => diffPayloads(pay('{"data":{"items":[{"id":1}]}}'), pay('{"data":{"items":[{"id":2}]}}'), { '["data.items': 'id' })).not.toThrow()
  const r = diffPayloads(pay('{"a":1}'), pay('{"a":2}'))
  expect(() => classify(r, pay(''), pay(''), [{ id: 'x', pairKey: null, kind: 'ignore', path: '["a' }])).not.toThrow()
  expect(['items', 'items[id=1].x', '$headers.date', '["a.b"]', 'roles[*]', '**.id', '$'].map(isValidPath)).toEqual([true, true, true, true, true, true, true])
  expect(['', '["a', 'items[', 'a[x]', 'a..b'].map(isValidPath)).toEqual([false, false, false, false, false])
})

describe('path edge cases (deferred minors)', () => {
  it('quotes an item key that is not a plain name, and reads it back', () => {
    const p = formatPath(['list', { key: 'my id', value: '4' }, 'x'])
    expect(p).toBe('list["my id"=4].x')
    expect(parsePath(p)).toEqual(['list', { key: 'my id', value: '4' }, 'x'])
    expect(isValidPath(p)).toBe(true)
    expect(matchPath('list["my id"=4].x', p)).toBe(true)
  })
  it('a body field named $status is not the status', () => {
    const body = formatPath(['$status'])
    expect(body).toBe('["$status"]')
    expect(matchPath('$status', body)).toBe(false)
    expect(matchPath(body, '$status')).toBe(false)
    expect(matchPath('$status', '$status')).toBe(true)
    expect(matchPath('$headers.date', formatPath(['$headers', 'date']))).toBe(false)
  })
  it('every item and "in a list" read the path, not the text', () => {
    expect(everyItem('["a[0]"].b[2].c')).toBe('["a[0]"].b[*].c')
    expect(everyItem('users[id=4].role')).toBe('users[*].role')
    expect(everyItem('list["my id"=4].x')).toBe('list[*].x')
    expect(inList('["a[0]"].b')).toBe(false)
    expect(inList('a[0]')).toBe(true)
    expect(inList('users[id=4].role')).toBe(true)
  })
})

describe('limits (deferred minors)', () => {
  it('notes stop at 20 and say how many more lists there were', () => {
    const lists = Array.from({ length: 50 }, () => ({ items: [{ n: 1 }] }))
    const r = diffPayloads(p({ list: lists }), p({ list: lists }), { 'list[*].items': 'id' })
    expect(r.notes).toHaveLength(21)
    expect(r.notes[20]).toBe('and 30 more lists compared by position')
  })
})
