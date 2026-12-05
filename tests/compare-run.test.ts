import { describe, expect, it, vi } from 'vitest'
import { newComparison, pairKeyOf, planPairs, type Comparison } from '../src/core/compare'
import { compareToJson, compareToJUnit, differenceLine, heldName, isWrite, reclassifyPair, runComparison, type CompareRunConfig, type PairResult } from '../src/core/compareRun'
import { InlineEngine, scriptPipeline } from '../src/core/scriptPipeline'
import { CookieTransport, type SendOptions, type Transport } from '../src/core/transport'
import { CookieJars } from '../src/core/cookies'
import { authPipeline } from '../src/core/auth'
import { defaultSettings, emptyAuth, kv, newCollection, newEnvironment, newRequest, type HistoryEntry, type HttpResponse, type PreparedRequest, type RequestDef } from '../src/core/types'

type Seen = { host: string; path: string; method: string; auth: string; jar?: string }
class Fake implements Transport {
  readonly label = 'fake'; readonly unrestricted = true
  seen: Seen[] = []
  constructor(private readonly reply: (s: Seen) => Partial<HttpResponse> = () => ({})) {}
  async send(p: PreparedRequest, o: SendOptions): Promise<HttpResponse> {
    const u = new URL(p.url)
    const s: Seen = { host: u.host, path: u.pathname, method: p.method, auth: p.headers.find(([k]) => k.toLowerCase() === 'authorization')?.[1] ?? '', jar: o.jar }
    this.seen.push(s)
    return { status: 200, statusText: 'OK', headers: [], body: '{"ok":true}', binary: false, size: 11, timeMs: 2, ...this.reply(s) }
  }
}

const col = newCollection('Shop')
const legacy = { ...newEnvironment('Legacy'), variables: [kv('baseUrl', 'http://old.test')] }
const v2 = { ...newEnvironment('V2'), variables: [kv('baseUrl', 'http://new.test')] }
const req = (name: string, method: RequestDef['method'], url: string, sort: number, extra: Partial<RequestDef> = {}) =>
  newRequest({ name, method, url, collectionId: col.id, sort, ...extra })

function setup(requests: RequestDef[], c: Partial<Comparison> = {}, extra: Partial<CompareRunConfig> = {}) {
  const comparison = newComparison('M', { oldEnvId: legacy.id, newEnvId: v2.id, scope: { collectionId: col.id, folderId: null }, ...c })
  const cfg: CompareRunConfig = { comparison, collections: [col], folders: [], requests, environments: [legacy, v2], globals: [], settings: defaultSettings, allowWrites: comparison.allowWrites, ...extra }
  return cfg
}
const pipelineFor = (t: Transport) => scriptPipeline({ engine: new InlineEngine(), transport: t, sendOptions: () => ({ ...defaultSettings }) })

describe('runComparison', () => {
  it('runs the same request against two environments; matching responses match', async () => {
    const t = new Fake()
    const r = await runComparison(setup([req('Me', 'GET', '{{baseUrl}}/me', 1)]), t, {})
    expect(t.seen.map((s) => s.host)).toEqual(['old.test', 'new.test'])
    expect(r.pairs.map((p) => p.state)).toEqual(['matches'])
    expect(r.error).toBeNull()
  })

  it('variables chain per side and never cross', async () => {
    const login = req('Login', 'POST', '{{baseUrl}}/login', 1, { scripts: { pre: '', post: "dx.env.set('token', dx.response.json('t'))" } })
    const me = req('Me', 'GET', '{{baseUrl}}/me', 2, { headers: [kv('Authorization', 'Bearer {{token}}')] })
    const t = new Fake((s) => (s.path === '/login' ? { body: JSON.stringify({ t: s.host === 'old.test' ? 'o' : 'n' }) } : {}))
    const r = await runComparison(setup([login, me], { setup: [login.id] }), t, pipelineFor(t))
    expect(t.seen.filter((s) => s.path === '/me' && s.host === 'old.test').map((s) => s.auth)).toEqual(['Bearer o'])
    expect(t.seen.filter((s) => s.path === '/me' && s.host === 'new.test').map((s) => s.auth)).toEqual(['Bearer n'])
    expect(r.pairs[0]).toMatchObject({ setup: true, state: 'setup-ok', differences: [] })
    expect(r.pairs[1].state).toBe('matches')
    expect(r.finalEnvironments.old!.find((v) => v.key === 'token')!.value).toBe('o')
    expect(r.finalEnvironments.new!.find((v) => v.key === 'token')!.value).toBe('n')
  })

  it('writes are skipped unless allowed; setup writes run either way', async () => {
    const login = req('Login', 'POST', '{{baseUrl}}/login', 1)
    const del = req('Delete', 'DELETE', '{{baseUrl}}/item', 2)
    const t = new Fake()
    const r = await runComparison(setup([login, del], { setup: [login.id] }), t, {})
    expect(r.pairs[1]).toMatchObject({ state: 'skipped', old: { skipped: 'writes' }, new: { skipped: 'writes' } })
    expect(t.seen.map((s) => s.path)).toEqual(['/login', '/login'])
    const t2 = new Fake()
    const r2 = await runComparison(setup([login, del], { setup: [login.id] }, { allowWrites: true }), t2, {})
    expect(r2.pairs[1].state).toBe('matches')
    expect(t2.seen.filter((s) => s.method === 'DELETE')).toHaveLength(2)
    expect(isWrite('get')).toBe(false); expect(isWrite('HEAD')).toBe(false); expect(isWrite('PATCH')).toBe(true)
  })

  it('an explicit pair with different paths, and its differences', async () => {
    const v1 = req('User v1', 'GET', '{{baseUrl}}/v1/users/1', 1)
    const v2r = newRequest({ name: 'Account v2', url: '{{baseUrl}}/v2/accounts/1' })
    const t = new Fake((s) => ({ body: JSON.stringify(s.path.startsWith('/v1') ? { userId: 1, role: 'admin' } : { accountId: 1, role: 'ADMIN' }) }))
    const r = await runComparison(setup([v1, v2r], { pairs: [{ id: 'p', old: { kind: 'request', requestId: v1.id }, new: { kind: 'request', requestId: v2r.id } }] }), t, {})
    expect(t.seen.map((s) => `${s.host}${s.path}`)).toEqual(['old.test/v1/users/1', 'new.test/v2/accounts/1'])
    expect(r.pairs).toHaveLength(1)
    expect(r.pairs[0].state).toBe('new')
    expect(r.pairs[0].differences.map((d) => `${d.kind} ${d.path}`).sort()).toEqual(['changed role', 'renamed userId'])
  })

  it('accepted differences make a pair expected', async () => {
    const me = req('Me', 'GET', '{{baseUrl}}/me', 1)
    const t = new Fake((s) => ({ body: JSON.stringify({ id: s.host === 'old.test' ? 1 : '1' }) }))
    const c = { rules: [{ id: 'a', pairKey: pairKeyOf(me.id), kind: 'accept' as const, accept: { change: 'type' as const, path: 'id', from: 'number' as const, to: 'string' as const } }] }
    expect((await runComparison(setup([me], c), t, {})).pairs[0].state).toBe('expected')
  })

  it("reference payload and example sides don't send; a missing history entry is reported", async () => {
    const me = req('Me', 'GET', '{{baseUrl}}/me', 1, { examples: [{ id: 'ex', name: 'Saved', status: 200, headers: [], body: '{"ok":true}' }] })
    const t = new Fake()
    const pairs = [
      { id: 'p1', old: { kind: 'request' as const, requestId: me.id }, new: { kind: 'payload' as const, status: 200, headers: [], body: '{"ok":false}' } },
      { id: 'p2', old: { kind: 'example' as const, requestId: me.id, exampleId: 'ex' }, new: { kind: 'history' as const, historyId: 'h1' } },
      { id: 'p3', old: { kind: 'example' as const, requestId: me.id, exampleId: 'ex' }, new: { kind: 'history' as const, historyId: 'gone' } },
    ]
    const history = [{ id: 'h1', at: 1, request: me, sent: { method: 'GET', url: 'x', headers: [], body: null, unresolved: [] }, response: { status: 200, statusText: 'OK', headers: [], body: '{"ok":true}', binary: false, size: 1, timeMs: 1 }, error: null }] as HistoryEntry[]
    const r = await runComparison(setup([me], { scope: null, pairs }, { history }), t, {})
    expect(t.seen.map((s) => s.host)).toEqual(['old.test'])
    expect(r.pairs.map((p) => p.state)).toEqual(['new', 'matches', 'skipped'])
    expect(r.pairs[2].new.skipped).toBe('missing')
  })

  it('a deleted request is skipped', async () => {
    const t = new Fake()
    const r = await runComparison(setup([], { scope: null, pairs: [{ id: 'p', old: { kind: 'request', requestId: 'gone' }, new: { kind: 'request', requestId: 'gone' } }] }), t, {})
    expect(r.pairs[0]).toMatchObject({ state: 'skipped', old: { skipped: 'missing' } })
    expect(t.seen).toEqual([])
  })

  it('a deleted environment refuses to run', async () => {
    const t = new Fake()
    const r = await runComparison(setup([req('Me', 'GET', '{{baseUrl}}/me', 1)], { newEnvId: 'gone' }), t, {})
    expect(r.error).toMatch(/environment .* no longer exists/i)
    expect(r.pairs).toEqual([])
    expect(t.seen).toEqual([])
  })

  it('a failing setup marks its side; the other side still runs', async () => {
    const login = req('Login', 'POST', '{{baseUrl}}/login', 1, { scripts: { pre: '', post: "test('logged in', () => expect(dx.response.status).to.equal(200))" } })
    const me = req('Me', 'GET', '{{baseUrl}}/me', 2)
    const t = new Fake((s) => (s.path === '/login' && s.host === 'old.test' ? { status: 500 } : {}))
    const r = await runComparison(setup([login, me], { setup: [login.id] }), t, pipelineFor(t))
    expect(r.setupFailed).toEqual({ old: true, new: false })
    expect(r.pairs[0].state).toBe('setup-failed')
    expect(r.pairs[1]).toMatchObject({ state: 'skipped', old: { skipped: 'setup-failed' }, new: { skipped: null } })
    expect(t.seen.filter((s) => s.path === '/me').map((s) => s.host)).toEqual(['new.test'])
  })

  it('each side uses its own cookie jar, scripts included', async () => {
    const me = req('Me', 'GET', '{{baseUrl}}/me', 1, { scripts: { pre: "await dx.send('http://side.test/ping')", post: '' } })
    const t = new Fake()
    await runComparison(setup([me], {}, { jarFor: (side) => `j-${side}` }), t, pipelineFor(t))
    expect(t.seen.map((s) => `${s.host}:${s.jar}`)).toEqual(['side.test:j-old', 'old.test:j-old', 'side.test:j-new', 'new.test:j-new'])
  })

  it('only runs the chosen pair, after setup', async () => {
    const login = req('Login', 'POST', '{{baseUrl}}/login', 1)
    const a = req('A', 'GET', '{{baseUrl}}/a', 2), b = req('B', 'GET', '{{baseUrl}}/b', 3)
    const t = new Fake()
    const r = await runComparison(setup([login, a, b], { setup: [login.id] }, { only: [pairKeyOf(b.id)] }), t, {})
    expect(t.seen.map((s) => s.path)).toEqual(['/login', '/login', '/b', '/b'])
    expect(r.pairs.map((p) => p.name)).toEqual(['Login', 'B'])
  })

  it('cancel stops between pairs', async () => {
    const ctrl = new AbortController()
    const a = req('A', 'GET', '{{baseUrl}}/a', 1), b = req('B', 'GET', '{{baseUrl}}/b', 2)
    const t = new Fake()
    const r = await runComparison(setup([a, b]), t, {}, { signal: ctrl.signal, onPair: () => ctrl.abort() })
    expect(r.stopped).toBe('cancelled')
    expect(t.seen.map((s) => s.path)).toEqual(['/a', '/a'])
  })

  it('a request that fails to send is an error for that pair, and the run goes on', async () => {
    const a = req('A', 'GET', '{{baseUrl}}/a', 1), b = req('B', 'GET', '{{baseUrl}}/b', 2)
    const t = new Fake()
    t.send = async function (p: PreparedRequest, o: SendOptions) { if (p.url.endsWith('/a') && p.url.includes('new')) throw new Error('refused'); return Fake.prototype.send.call(this, p, o) }
    const r = await runComparison(setup([a, b]), t, {})
    expect(r.pairs.map((p) => p.state)).toEqual(['error', 'matches'])
    expect(r.pairs[0].new.error).toMatch(/refused/)
  })

  describe('the two sides stay apart (review findings)', () => {
    it('cookies never cross, with no jarFor, the same environment on both sides, or none', async () => {
      for (const envs of [{ oldEnvId: legacy.id, newEnvId: legacy.id }, { oldEnvId: null, newEnvId: null }]) {
        const jars = new CookieJars()
        const seen: string[] = []
        const inner: Transport = { label: 'x', unrestricted: true, send: async (p) => {
          const path = new URL(p.url).pathname
          seen.push(`${path}:${p.headers.find(([k]) => k.toLowerCase() === 'cookie')?.[1] ?? ''}`)
          return { status: 200, statusText: 'OK', headers: path === '/login' ? [['set-cookie', `sid=${seen.length}`]] : [], body: '{}', binary: false, size: 2, timeMs: 1 }
        } }
        const t = new CookieTransport(inner, (k) => jars.get(k ?? 'default'), () => true, () => 'default')
        const login = req('Login', 'GET', 'http://one.test/login', 1)
        const me = req('Me', 'GET', 'http://one.test/me', 2)
        await runComparison(setup([login, me], { ...envs }), t, {})
        // Pair by pair, old then new: each login sets its own sid; each side's Me sends only its own.
        expect(seen).toEqual(['/login:', '/login:', '/me:sid=1', '/me:sid=2'])
        // The jars in use elsewhere (the environment's, the workspace's) are untouched; the run used jars of its own.
        expect(Object.keys(jars.entries()).every((k) => k.startsWith('compare:'))).toBe(true)
      }
    })

    it('a script that turns a GET into a write is not sent while writes are off', async () => {
      const me = req('Me', 'GET', '{{baseUrl}}/me', 1, { scripts: { pre: "pm.request.method = 'DELETE'", post: '' } })
      const t = new Fake()
      const r = await runComparison(setup([me]), t, pipelineFor(t))
      expect(t.seen).toEqual([])
      expect(r.pairs[0]).toMatchObject({ state: 'skipped', old: { skipped: 'writes' }, new: { skipped: 'writes' } })
    })

    it('dx.send with a write method is refused while writes are off', async () => {
      const me = req('Me', 'GET', '{{baseUrl}}/me', 1, { scripts: { pre: "await dx.send({ url: 'http://side.test/x', method: 'DELETE' })", post: '' } })
      const t = new Fake()
      await runComparison(setup([me]), t, pipelineFor(t))
      expect(t.seen.filter((s) => s.method === 'DELETE')).toEqual([])
    })

    it('browser requests count as writes unless they are setup', async () => {
      const web = req('Web login', 'GET', 'http://login.test', 1, { protocol: 'browser' })
      const r = await runComparison(setup([web]), new Fake(), {})
      expect(r.pairs[0].state).toBe('skipped')
    })

    it('dx.vars chain from request to request on a side', async () => {
      const login = req('Login', 'POST', '{{baseUrl}}/login', 1, { scripts: { pre: '', post: "dx.vars.set('tok', dx.response.json('t'))" } })
      const me = req('Me', 'GET', '{{baseUrl}}/me', 2, { headers: [kv('Authorization', 'Bearer {{tok}}')] })
      const t = new Fake((s) => (s.path === '/login' ? { body: JSON.stringify({ t: s.host === 'old.test' ? 'o' : 'n' }) } : {}))
      await runComparison(setup([login, me], { setup: [login.id] }), t, pipelineFor(t))
      expect(t.seen.filter((s) => s.path === '/me').map((s) => `${s.host}:${s.auth}`)).toEqual(['old.test:Bearer o', 'new.test:Bearer n'])
    })

    it('collection variables and globals set on one side are not seen on the other', async () => {
      const a = req('A', 'POST', '{{baseUrl}}/a', 1, { scripts: { pre: '', post: "if (dx.response.json('side') === 'old') { dx.collection.set('c', 'old-c'); dx.globals.set('g', 'old-g') }" } })
      const b = req('B', 'GET', '{{baseUrl}}/b', 2, { headers: [kv('X-C', '{{c}}|{{g}}')] })
      const seen: string[] = []
      const t: Transport = { label: 'x', unrestricted: true, send: async (p) => {
        const u = new URL(p.url)
        if (u.pathname === '/b') seen.push(`${u.host}:${p.headers.find(([k]) => k === 'X-C')?.[1]}`)
        return { status: 200, statusText: 'OK', headers: [], body: JSON.stringify({ side: u.host === 'old.test' ? 'old' : 'new' }), binary: false, size: 2, timeMs: 1 }
      } }
      await runComparison(setup([a, b], { setup: [a.id] }), t, pipelineFor(t))
      expect(seen).toEqual(['old.test:old-c|old-g', 'new.test:{{c}}|{{g}}'])
    })

    it('a setup request its own script skips counts as a failed setup', async () => {
      const login = req('Login', 'POST', '{{baseUrl}}/login', 1, { scripts: { pre: 'dx.skip()', post: '' } })
      const r = await runComparison(setup([login], { setup: [login.id] }), new Fake(), pipelineFor(new Fake()))
      expect(r.pairs[0].state).toBe('setup-failed')
    })

    it.each(['collection', 'request'] as const)('a refreshed OAuth token (on the %s) is kept per side, so a rotating refresh token is not spent twice', async (owner) => {
      // Each server hands out a new refresh token and refuses the one it replaced.
      const valid = new Map([['old.test', 'old-r1'], ['new.test', 'new-r1']])
      let n = 0
      const t: Transport = { label: 'fake', unrestricted: true, async send(p) {
        const u = new URL(p.url)
        if (u.pathname === '/token') {
          const rt = new URLSearchParams(p.body ?? '').get('refresh_token')
          if (rt !== valid.get(u.host)) return { status: 400, statusText: 'Bad', headers: [], body: '{"error":"invalid_grant"}', binary: false, size: 0, timeMs: 1 }
          n++; valid.set(u.host, `${u.host}-r${n + 1}`)
          return { status: 200, statusText: 'OK', headers: [], body: JSON.stringify({ access_token: `${u.host}-a${n}`, refresh_token: valid.get(u.host), expires_in: 3600 }), binary: false, size: 0, timeMs: 1 }
        }
        const auth = p.headers.find(([k]) => k.toLowerCase() === 'authorization')?.[1] ?? ''
        return { status: auth.startsWith(`Bearer ${u.host}-a`) ? 200 : 401, statusText: '', headers: [], body: '{"ok":true}', binary: false, size: 11, timeMs: 1 }
      } }
      const oauth = { ...emptyAuth('oauth2'), tokenUrl: '{{baseUrl}}/token', accessToken: 'expired', refreshToken: '{{rt}}', expiresAt: 1 }
      const envs = [{ ...legacy, variables: [...legacy.variables, kv('rt', 'old-r1')] }, { ...v2, variables: [...v2.variables, kv('rt', 'new-r1')] }]
      const a = req('A', 'GET', '{{baseUrl}}/a', 1, owner === 'request' ? { auth: oauth } : {})
      const b = req('B', 'GET', '{{baseUrl}}/b', 2, owner === 'request' ? { auth: oauth } : {})
      const twice = { id: 'again', old: { kind: 'request' as const, requestId: a.id }, new: { kind: 'request' as const, requestId: a.id } }
      // On the request: the same request twice on each side; on the collection: two requests that inherit it.
      const c = owner === 'request' ? { scope: null, pairs: [twice, { ...twice, id: 'again2' }] } : { pairs: [twice] }
      const cfg = setup([a, b], c, { environments: envs, collections: [owner === 'collection' ? { ...col, auth: oauth } : col] })
      expect(planPairs(cfg.comparison, cfg)).toHaveLength(2)
      const r = await runComparison(cfg, t, authPipeline({}, t))
      expect(r.pairs.map((p) => [p.name, p.old.error, p.new.error, p.old.payload?.status, p.new.payload?.status])).toEqual(r.pairs.map((p) => [p.name, null, null, 200, 200]))
      expect(r.secrets).toEqual(expect.arrayContaining(['old.test-a1']))
    })
    it('review: ordinary auth* settings are not secrets; whole values like "true" never count', () => {
      for (const k of ['authDomain', 'authAudience', 'authIssuer', 'authType', 'authEnabled', 'authPort', 'accountSid', 'tokenUrl', 'author']) expect(heldName(k), k).toBe(false)
      for (const k of ['auth', 'authHeader', 'basicAuth', 'xAuth', 'jwt', 'sid', 'bearer', 'bearerToken', 'token', 'apiKey']) expect(heldName(k), k).toBe(true)
      const p = reclassifyPair({ key: 'p', name: 'Flags', path: '', setup: false, explicit: true, old: { payload: { status: 200, headers: [], body: '{"on":"true","n":1}' }, timeMs: 1, error: null, skipped: null, tests: [], url: '', method: 'GET' }, new: { payload: { status: 200, headers: [], body: '{"on":"false","n":2}' }, timeMs: 1, error: null, skipped: null, tests: [], url: '', method: 'GET' }, differences: [], truncated: 0, notes: [], state: 'matches' }, [])
      expect(p.differences.map((d) => differenceLine(d, { known: ['true', 'false', 'Bearer'] }))).toEqual(['on: "true" → "false"', 'n: 1 → 2'])
    })
    it('review: a deleted scope is an error for the run, not 0 pairs that pass', async () => {
      const r = await runComparison(setup([req('Me', 'GET', '{{baseUrl}}/me', 1)], { scope: { collectionId: col.id, folderId: 'deleted-folder' } }), new Fake(), {})
      expect(r.error).toBe('The folder this comparison runs was deleted. Pick another one in Settings.')
      expect(r.pairs).toEqual([])
    })
    it('review: the auth a request sends with is known, an API key in the query too; an empty bearer adds nothing', async () => {
      const q = req('Q', 'GET', '{{baseUrl}}/q', 1, { auth: { ...emptyAuth('apikey'), key: 'appid', value: '{{appKey}}', in: 'query' } })
      const empty = req('E', 'GET', '{{baseUrl}}/e', 2, { headers: [kv('Authorization', 'Bearer ')] })
      const envs = [{ ...legacy, variables: [...legacy.variables, kv('appKey', 'APPIDold123456')] }, { ...v2, variables: [...v2.variables, kv('appKey', 'APPIDnew654321')] }]
      const t = new Fake()
      const r = await runComparison(setup([q, empty], {}, { environments: envs }), t, authPipeline({}, t))
      expect(r.secrets).toEqual(expect.arrayContaining(['APPIDold123456', 'APPIDnew654321']))
      expect(r.secrets.filter((s) => s.trim().length < 4 || /^bearer\s*$/i.test(s))).toEqual([])
    })
    it('the run knows script-set auth/jwt/sid/bearer values and a token replaced within one pair, but not URLs (R6)', async () => {
      const me = req('Me', 'GET', '{{baseUrl}}/me', 1, {
        headers: [kv('Authorization', 'Bearer {{token}}')],
        scripts: { pre: "dx.env.set('token', 'firstTOKEN111'); dx.env.set('authHeader', 'zzAUTHval999'); dx.env.set('jwt', 'zzJWTval888'); dx.vars.set('sid', 'zzSIDval777'); dx.env.set('tokenUrl', 'http://old.test/oauth/token'); dx.env.set('author', 'Ann Writer')", post: "dx.env.set('token', 'secondTOKEN222')" },
      })
      const t = new Fake()
      const r = await runComparison(setup([me]), t, pipelineFor(t))
      expect(t.seen.map((s) => s.auth)).toEqual(['Bearer firstTOKEN111', 'Bearer firstTOKEN111'])
      for (const v of ['firstTOKEN111', 'secondTOKEN222', 'zzAUTHval999', 'zzJWTval888', 'zzSIDval777']) expect(r.secrets).toContain(v)
      expect(r.secrets).not.toContain('http://old.test/oauth/token')
      expect(r.secrets).not.toContain('Ann Writer')
    })
    it('with the same environment on both sides nothing is handed back to save; otherwise the starting rows come too', async () => {
      const me = req('Me', 'GET', '{{baseUrl}}/me', 1)
      const same = await runComparison(setup([me], { newEnvId: legacy.id }), new Fake(), {})
      expect(same.finalEnvironments).toEqual({ old: null, new: null })
      const two = await runComparison(setup([me]), new Fake(), {})
      expect(two.startEnvironments.old).toEqual(legacy.variables)
      expect(two.startEnvironments.new).toEqual(v2.variables)
    })
  })
})

describe('reclassifyPair', () => {
  const side = (body: string) => ({ payload: { status: 200, headers: [], body }, timeMs: 1, error: null, skipped: null, tests: [], url: '', method: 'GET' })
  const base: PairResult = { key: 'p', name: 'P', path: '', setup: false, explicit: true, old: side('{"a":1,"b":1}'), new: side('{"a":2,"b":1}'), differences: [], truncated: 0, notes: [], state: 'matches' }
  it('rates a saved result again under the rules as they are now, without sending', () => {
    expect(reclassifyPair(base, []).state).toBe('new')
    const accepted = reclassifyPair(base, [{ id: 'r', pairKey: 'p', kind: 'accept', accept: { change: 'changed', path: 'a', from: 1, to: 2 } }])
    expect([accepted.state, accepted.differences.map((d) => d.state)]).toEqual(['expected', ['expected']])
    expect(reclassifyPair(base, [{ id: 'r', pairKey: 'other', kind: 'ignore', path: 'a' }]).state).toBe('new') // another pair's rule
    expect(reclassifyPair(base, [{ id: 'r', pairKey: null, kind: 'ignore', path: 'a' }]).state).toBe('matches')
  })
  it('leaves setup, skipped and failed pairs as they were', () => {
    const skipped: PairResult = { ...base, old: { ...side(''), payload: null, skipped: 'writes' }, state: 'skipped' }
    expect(reclassifyPair(skipped, [])).toBe(skipped)
    const setup: PairResult = { ...base, setup: true, state: 'setup-ok' }
    expect(reclassifyPair(setup, [])).toBe(setup)
  })
})

describe('reports keep secrets out', () => {
  const side = (headers: [string, string][], body: string) => ({ payload: { status: 200, headers, body }, timeMs: 1, error: null, skipped: null, tests: [], url: '', method: 'GET' })
  const pair = (): PairResult => reclassifyPair({ key: 'p', name: 'Login', path: 'Auth', setup: false, explicit: true,
    old: side([['Set-Cookie', 'sid=OLDSESSION123']], '{"access_token":"tokOLD1234567","name":"Ann","note":"pw hunter22secret","profile":{"apiKey":"keyOLD99999"}}'),
    new: side([['Set-Cookie', 'sid=NEWSESSION456']], '{"access_token":"tokNEW7654321","name":"Bo","note":"pw hunter33secret","profile":{"apiKey":"keyNEW88888"}}'),
    differences: [], truncated: 0, notes: [], state: 'matches' }, newComparison('X').rules)
  it('JSON, JUnit and the console lines hide secret values; ignored differences carry no values', () => {
    const p = pair()
    expect(p.differences.find((d) => d.path === '$headers.set-cookie')!.state).toBe('ignored')
    const result = { pairs: [p], error: null, setupFailed: { old: false, new: false }, finalEnvironments: { old: null, new: null }, startEnvironments: { old: null, new: null }, durationMs: 1, stopped: 'done' as const, secrets: [] }
    const known = ['hunter22secret', 'hunter33secret']
    const texts = [compareToJson(result, 'X', { known }), compareToJUnit(result, 'X', { known }), ...p.differences.map((d) => differenceLine(d, { known }))]
    for (const t of texts) for (const secret of ['OLDSESSION123', 'NEWSESSION456', 'tokOLD1234567', 'tokNEW7654321', 'hunter22secret', 'hunter33secret', 'keyOLD99999', 'keyNEW88888']) expect(t).not.toContain(secret)
    expect(texts[0]).toContain('"Ann"'); expect(texts[1]).toContain('Ann')
    const ignored = JSON.parse(texts[0]).pairs[0].differences.find((d: { path: string }) => d.path === '$headers.set-cookie')
    expect(ignored).toEqual({ path: '$headers.set-cookie', kind: 'changed', state: 'ignored', ruleId: expect.any(String) })
  })
  it('hides secrets in paths, under any secret-named parent, inside objects and across renames', () => {
    const rules = [...newComparison('X').rules, { id: 'k', pairKey: null, kind: 'arrayKey' as const, path: 'sessions', key: 'token' }, { id: 'i', pairKey: null, kind: 'ignore' as const, path: 'sessions[token=tokIGN0987654].n' }]
    const p = reclassifyPair({ key: 'p', name: 'Me', path: 'Auth', setup: false, explicit: true,
      old: side([], JSON.stringify({ sessions: [{ token: 'tokOLD12345', n: 1 }, { token: 'tokIGN0987654', n: 1 }], session: { id: 'aaaaaaaa1' }, credentials: [{ value: 'olds3cretval' }], auth: null, a: { k: 'hunter2hunter2' }, name: 'Ann' })),
      new: side([], JSON.stringify({ sessions: [{ token: 'tokOLD12345', n: 2 }, { token: 'tokIGN0987654', n: 2 }], session: { id: 'bbbbbbbb2' }, credentials: [{ value: 'news3cretval' }], auth: { tokens: ['opaqueRefresh99'] }, password: { k: 'hunter2hunter2' }, name: 'Bo' })),
      differences: [], truncated: 0, notes: [], state: 'matches' }, rules)
    expect(p.differences.some((d) => d.kind === 'renamed' && d.to === 'password')).toBe(true)
    const result = { pairs: [p], error: null, setupFailed: { old: false, new: false }, finalEnvironments: { old: null, new: null }, startEnvironments: { old: null, new: null }, durationMs: 1, stopped: 'done' as const, secrets: [] }
    const texts = [compareToJson(result, 'X'), compareToJUnit(result, 'X'), ...p.differences.map((d) => differenceLine(d))]
    for (const t of texts) for (const secret of ['tokOLD12345', 'tokIGN0987654', 'aaaaaaaa1', 'bbbbbbbb2', 'olds3cretval', 'news3cretval', 'opaqueRefresh99', 'hunter2hunter2']) expect(t).not.toContain(secret)
    expect(texts[0]).toContain('"Bo"') // ordinary values stay readable
  })
  describe('deferred minors R5 and R7', () => {
    const run = (p: PairResult) => ({ pairs: [p], error: null, setupFailed: { old: false, new: false }, finalEnvironments: { old: null, new: null }, startEnvironments: { old: null, new: null }, durationMs: 1, stopped: 'done' as const, secrets: [] })
    const texts = (p: PairResult, known: string[]) => [compareToJson(run(p), 'X', { known }), compareToJUnit(run(p), 'X', { known }), ...p.differences.map((d) => differenceLine(d, { known }))]
    it('a known secret held as a number (an OTP) is hidden', () => {
      const p = reclassifyPair({ key: 'p', name: 'Pin', path: '', setup: false, explicit: true, old: side([], '{"pin":482913,"n":1}'), new: side([], '{"pin":771204,"n":2}'), differences: [], truncated: 0, notes: [], state: 'matches' }, [])
      for (const t of texts(p, ['482913', '771204'])) { expect(t).not.toContain('482913'); expect(t).not.toContain('771204') }
      expect(texts(p, ['482913', '771204'])[0]).toContain('"new": 2') // other numbers stay
    })
    it('test names, query keys and codes, and a known value that holds a token pattern are hidden whole', () => {
      const s = { ...side([], '{}'), url: 'http://old.test/cb?code=authCODE7788&key=AIzaKEY556677&page=2',
        tests: [{ name: 'logged in as tester with pw-Kq7Zr Bearer abcdefghijk', passed: false, error: 'pw-Kq7Zr Bearer abcdefghijk' }] }
      const p = reclassifyPair({ key: 'p', name: 'Cb', path: '', setup: false, explicit: true, old: s, new: s, differences: [], truncated: 0, notes: [], state: 'matches' }, [])
      const json = compareToJson(run(p), 'X', { known: ['pw-Kq7Zr Bearer abcdefghijk'] })
      for (const secret of ['authCODE7788', 'AIzaKEY556677', 'pw-Kq7Zr', 'abcdefghijk']) expect(json).not.toContain(secret)
      expect(json).toContain('page=2')
      expect(json).toContain('logged in as tester')
    })
  })
  it('rating again after a rule change re-uses the diff (no parsing again)', () => {
    const p = pair()
    const spy = vi.spyOn(JSON, 'parse')
    try {
      const again = reclassifyPair(p, [...newComparison('X').rules, { id: 'i', pairKey: null, kind: 'ignore', path: 'name' }])
      expect(again.differences.find((d) => d.path === 'name')!.state).toBe('ignored')
      expect(spy).not.toHaveBeenCalled()
    } finally { spy.mockRestore() }
  })
})
