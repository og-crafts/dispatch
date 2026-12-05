// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'esbuild'

// Builds the real bundle (catches bundling breakage, like a CommonJS dependency) and runs it against a local server.
const run = promisify(execFile)
const dir = mkdtempSync(join(tmpdir(), 'dispatch-cli-'))
const cli = join(dir, 'dispatch-run.mjs')
let server: Server
let port = 0

beforeAll(async () => {
  await build({ entryPoints: ['src/cli/main.ts'], bundle: true, platform: 'node', format: 'esm', target: 'node20', outfile: cli, logLevel: 'silent',
    banner: { js: "import { createRequire as __createRequire } from 'node:module';\nconst require = __createRequire(import.meta.url);" } })
  server = createServer((req, res) => {
    res.writeHead(req.url === '/fail' ? 500 : 200, { 'content-type': 'application/json', ...(req.url === '/old/login' ? { 'set-cookie': 'sid=1; Path=/' } : {}) })
    if (req.url?.endsWith('/issue')) { res.end(JSON.stringify({ access: `live${req.url.split('/')[1]}tok9876` })); return }
    res.end(JSON.stringify({ path: req.url, who: req.headers['x-who'] ?? null, cookie: req.headers.cookie ?? null }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => { port = (server.address() as { port: number }).port; r() }))
  const col = {
    info: { name: 'CLI', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    variable: [{ key: 'base', value: `http://127.0.0.1:${port}` }],
    item: [
      { name: 'ok', request: { method: 'GET', url: '{{base}}/ok', header: [{ key: 'X-Who', value: '{{who}}' }] },
        event: [{ listen: 'test', script: { exec: [`pm.test('who', () => pm.expect(pm.response.json().who).to.equal(pm.variables.get('who')))`] } }] },
      { name: 'fail', request: { method: 'GET', url: '{{base}}/fail' }, event: [{ listen: 'test', script: { exec: [`pm.test('2xx', () => pm.response.to.be.ok)`] } }] },
    ],
  }
  writeFileSync(join(dir, 'col.json'), JSON.stringify(col))
  writeFileSync(join(dir, 'data.csv'), 'who\nann\nbo\n')
}, 60_000)
afterAll(() => server?.close())

const exec = async (args: string[], env: Record<string, string> = {}) => {
  try { const r = await run(process.execPath, [cli, ...args], { env: { ...process.env, NO_COLOR: '1', ...env } }); return { code: 0, out: r.stdout + r.stderr } }
  catch (e) { const x = e as { code: number; stdout: string; stderr: string }; return { code: x.code, out: x.stdout + x.stderr } }
}

describe('dispatch-run', () => {
  it('runs a flow from an export, following the failed branch', async () => {
    const { exportWorkspace } = await import('../src/core/backup')
    const { newFlow, newNode } = await import('../src/core/flows')
    const { newCollection, newRequest } = await import('../src/core/types')
    const c = newCollection('Flowy')
    const ok = newRequest({ name: 'ok', url: `http://127.0.0.1:${port}/ok`, collectionId: c.id })
    const bad = newRequest({ name: 'fail', url: `http://127.0.0.1:${port}/fail`, collectionId: c.id })
    const f = newFlow('Smoke')
    const a = { ...newNode('request', 0, 0), label: 'ok', config: { requestId: ok.id } }
    const b = { ...newNode('request', 0, 0), label: 'fail', config: { requestId: bad.id } }
    const end = { ...newNode('end', 0, 0), label: 'Recovered', config: { outcome: 'pass' } }
    f.nodes.push(a, b, end)
    f.edges.push({ id: 'e1', from: f.nodes[0].id, port: 'next', to: a.id }, { id: 'e2', from: a.id, port: 'ok', to: b.id }, { id: 'e3', from: b.id, port: 'failed', to: end.id })
    writeFileSync(join(dir, 'flow.json'), exportWorkspace({ collections: [c], folders: [], requests: [ok, bad], environments: [], flows: [f] }))
    const r = await exec(['flow', join(dir, 'flow.json'), '--flow', 'Smoke', '--json', join(dir, 'flow-report.json')])
    expect(r.out).toContain('Flow: Smoke')
    expect(r.out).toMatch(/✓ ok 200 → ok/)
    expect(r.out).toMatch(/✗ fail 500 → failed/)
    expect(r.out).toContain('Passed')
    expect(r.code).toBe(0)
    expect(JSON.parse(readFileSync(join(dir, 'flow-report.json'), 'utf8')).steps).toHaveLength(4)
    expect((await exec(['flow', join(dir, 'flow.json'), '--flow', 'Nope'])).code).toBe(2)
  })

  it('runs a workspace folder: --env by name, --flow, and secrets from DISPATCH_SECRET_* or the encrypted file', async () => {
    const { mkdirSync } = await import('node:fs')
    const { stringify } = await import('yaml')
    const { workspaceToFiles } = await import('../src/core/workspaceFiles')
    const { deriveKeys, sealVault } = await import('../src/core/secretsVault')
    const { newCollection, newEnvironment, newRequest, kv } = await import('../src/core/types')
    const { newFlow, newNode } = await import('../src/core/flows')
    const col = { ...newCollection('Shop'), variables: [kv('base', `http://127.0.0.1:${port}`)] }
    const req = { ...newRequest({ name: 'who', url: '{{base}}/ok', collectionId: col.id }), headers: [kv('X-Who', '{{who}}')],
      scripts: { pre: '', post: "test('the secret was sent', () => expect(dx.response.json().who).to.equal('ann'))" } }
    const env = { ...newEnvironment('Staging'), variables: [kv('who', 'ann', true, { secret: true })] }
    const flow = newFlow('Smoke')
    const node = { ...newNode('request', 0, 0), label: 'who', config: { requestId: req.id } }
    flow.nodes.push(node); flow.edges.push({ id: 'e1', from: flow.nodes[0].id, port: 'next', to: node.id })
    const d = join(dir, 'workspace')
    for (const f of workspaceToFiles({ space: { id: 'ws1', name: 'Shop work' }, collections: [col], folders: [], requests: [req], environments: [env], flows: [flow] }, (v) => stringify(v, { lineWidth: 0 }))) {
      mkdirSync(join(d, f.path, '..'), { recursive: true }); writeFileSync(join(d, f.path), f.text)
    }
    expect(readFileSync(join(d, 'environments', 'staging.env.yaml'), 'utf8')).not.toContain('ann') // the files never hold it

    // Without the secret the test fails; DISPATCH_SECRET_WHO fills it.
    expect((await exec([d, '--env', 'Staging'])).code).toBe(1)
    let r = await exec([d, '--env', 'Staging'], { DISPATCH_SECRET_WHO: 'ann' })
    expect(r.out).toMatch(/✓ GET\s+who Shop/)
    expect(r.out).toContain('tests 1 passed')
    expect(r.code).toBe(0)
    // An unknown environment name is a usage error that lists the ones there are.
    r = await exec([d, '--env', 'Prod'])
    expect(r.code).toBe(2); expect(r.out).toContain('Found: Staging')
    // --flow on a workspace folder.
    r = await exec([d, '--env', 'Staging', '--flow', 'Smoke'], { DISPATCH_SECRET_WHO: 'ann' })
    expect(r.out).toContain('Flow: Smoke'); expect(r.code).toBe(0)

    // The encrypted secrets file from "Sync secrets", opened with DISPATCH_VAULT_PASSPHRASE.
    const keys = await deriveKeys('ci passphrase here', undefined, 1000)
    writeFileSync(join(d, 'secrets.dispatch-vault'), await sealVault({ environments: { [env.id]: { who: 'ann' } }, collections: {} }, keys))
    r = await exec([d, '--env', 'Staging'])
    expect(r.out).toContain('set DISPATCH_VAULT_PASSPHRASE'); expect(r.code).toBe(1)
    r = await exec([d, '--env', 'Staging'], { DISPATCH_VAULT_PASSPHRASE: 'ci passphrase here' })
    expect(r.out).toContain('tests 1 passed'); expect(r.code).toBe(0)
    r = await exec([d, '--env', 'Staging'], { DISPATCH_VAULT_PASSPHRASE: 'not it' })
    expect(r.code).toBe(2); expect(r.out).toContain('passphrase')
    // DISPATCH_SECRET_* wins over the file.
    r = await exec([d, '--env', 'Staging'], { DISPATCH_VAULT_PASSPHRASE: 'ci passphrase here', DISPATCH_SECRET_WHO: 'bo' })
    expect(r.code).toBe(1)
  }, 60_000)

  it('runs a collection folder', async () => {
    const { mkdirSync } = await import('node:fs')
    const d = join(dir, 'folder-col'); mkdirSync(join(d, 'sub'), { recursive: true })
    writeFileSync(join(d, 'dispatch.collection.yaml'), `id: c1\nname: Folder col\nvariables:\n  - key: base\n    value: http://127.0.0.1:${port}\n`)
    writeFileSync(join(d, 'sub', '_folder.yaml'), 'id: f1\nname: Sub\n')
    writeFileSync(join(d, 'sub', 'ok.req.yaml'), `id: r1\nname: ok\nmethod: GET\nurl: "{{base}}/ok"\nscripts:\n  post: pm.test('200', () => pm.response.to.have.status(200))\n`)
    const r = await exec([d])
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/✓ GET\s+ok Folder col \/ Sub/)
    expect(r.out).toContain('tests 1 passed')
  })
  it('serves the collection over MCP (stdio)', async () => {
    const { spawn } = await import('node:child_process')
    const { createInterface } = await import('node:readline')
    const { LineWire, McpClient } = await import('../src/core/mcp')
    const p = spawn(process.execPath, [cli, 'mcp', join(dir, 'col.json'), '--env-var', 'who=bot', '--allow-methods', 'GET'], { stdio: ['pipe', 'pipe', 'pipe'] })
    const wire = new LineWire(async (line) => { p.stdin.write(`${line}\n`) }, async () => { p.stdin.end() })
    createInterface({ input: p.stdout }).on('line', (l) => wire.onLine(l))
    const c = new McpClient(wire)
    await c.initialize()
    expect(c.serverInfo.name).toBe('dispatch')
    expect((await c.listTools()).map((t) => t.name)).toEqual(['list_requests', 'get_request', 'send_request', 'run_collection'])
    expect((await c.callTool('list_requests', {})).content[0].text).toMatch(/GET\s+ok\s+\{\{base\}\}\/ok/)
    const sent = await c.callTool('send_request', { name: 'ok' })
    expect(sent.isError).toBeUndefined()
    expect(sent.content[0].text).toMatch(/→ 200 OK/)
    expect(sent.content[0].text).toContain('"who":"bot"')
    expect(sent.content[0].text).toContain('✓ who')
    const withVar = await c.callTool('send_request', { name: 'ok', variables: { who: 'override' } })
    expect(withVar.content[0].text).toContain('"who":"override"')
    const run = await c.callTool('run_collection', {})
    expect(run.isError).toBe(true) // the 'fail' request returns 500
    expect(run.content[0].text).toMatch(/2 requests .* 1 failed/)
    await c.close()
  })
  it('prints help', async () => {
    const r = await exec(['--help'])
    expect(r.code).toBe(0); expect(r.out).toContain('dispatch-run load')
  })
  it('runs a collection with a data file, writes JUnit and fails on a failing test', async () => {
    const r = await exec([join(dir, 'col.json'), '-d', join(dir, 'data.csv'), '--junit', join(dir, 'out.xml')])
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/2 iterations, 4 requests.*tests 2 passed, 2 failed/s)
    expect(readFileSync(join(dir, 'out.xml'), 'utf8')).toContain('failures="2"')
  })
  it('passes when only the good folder runs, and rejects bad usage', async () => {
    const ok = await exec([join(dir, 'col.json'), '--env-var', 'who=zed', '-c', 'CLI'])
    expect(ok.out).toContain('✓ who')
    expect((await exec([join(dir, 'missing.json')])).code).toBe(2)
    expect((await exec(['load', join(dir, 'col.json')])).out).toContain('--i-have-permission')
  })
})

describe('dispatch-run compare', () => {
  let d = ''
  beforeAll(async () => {
    const { mkdirSync } = await import('node:fs')
    const { stringify } = await import('yaml')
    const { workspaceToFiles } = await import('../src/core/workspaceFiles')
    const { newComparison, pairKeyOf } = await import('../src/core/compare')
    const { newCollection, newEnvironment, newRequest, kv } = await import('../src/core/types')
    const shop = newCollection('Shop')
    const user = { ...newRequest({ name: 'User', url: '{{base}}/user', collectionId: shop.id, sort: 1 }), headers: [kv('X-Who', '{{token}}')] }
    const make = newRequest({ name: 'Make', method: 'POST', url: '{{base}}/make', collectionId: shop.id, sort: 2 })
    const auth = newCollection('Auth')
    const login = newRequest({ name: 'Login', url: '{{base}}/login', collectionId: auth.id, sort: 1 })
    const me = newRequest({ name: 'Me', url: '{{base}}/me', collectionId: auth.id, sort: 2 })
    const legacy = { ...newEnvironment('Legacy'), variables: [kv('base', `http://127.0.0.1:${port}/old`), kv('token', '', true, { secret: true })] }
    const v2 = { ...newEnvironment('V2'), variables: [kv('base', `http://127.0.0.1:${port}/new`), kv('token', '', true, { secret: true })] }
    const envs = { oldEnvId: legacy.id, newEnvId: v2.id }
    const expected = newComparison('Expected', { ...envs, scope: { collectionId: shop.id, folderId: null } })
    expected.rules.push({ id: 'a1', pairKey: pairKeyOf(user.id), kind: 'accept', accept: { change: 'changed', path: 'path', from: '/old/user', to: '/new/user' } })
    const strict = newComparison('Strict', { ...envs, scope: { collectionId: shop.id, folderId: null } })
    const cookies = newComparison('Cookies', { ...envs, scope: { collectionId: auth.id, folderId: null }, setup: [login.id] })
    // A login that stores the token it gets back: the value is secret from then on, though nobody typed it.
    const keys = newCollection('Keys')
    const issue = { ...newRequest({ name: 'Issue', url: '{{base}}/issue', collectionId: keys.id, sort: 1 }), scripts: { pre: '', post: "pm.environment.set('token', pm.response.json().access)" } }
    const echo = { ...newRequest({ name: 'Echo', url: '{{base}}/echo?k={{token}}', collectionId: keys.id, sort: 2 }), headers: [kv('X-Who', '{{token}}')] }
    const tokens = newComparison('Tokens', { ...envs, scope: { collectionId: keys.id, folderId: null }, setup: [issue.id] })
    const gone = newComparison('Gone', { ...envs, scope: { collectionId: shop.id, folderId: 'deleted-folder' } })
    d = join(dir, 'compare-ws')
    for (const f of workspaceToFiles({ space: { id: 'ws2', name: 'Compare' }, collections: [shop, auth, keys], folders: [], requests: [user, make, login, me, issue, echo], environments: [legacy, v2], flows: [], comparisons: [expected, strict, cookies, tokens, gone] }, (v) => stringify(v, { lineWidth: 0 }))) {
      mkdirSync(join(d, f.path, '..'), { recursive: true }); writeFileSync(join(d, f.path), f.text)
    }
  })

  it('exit 0 when only expected differences', async () => {
    const r = await exec(['compare', d, '--comparison', 'Expected'])
    expect(r.out).toMatch(/User .*expected only/)
    expect(r.code).toBe(0)
  })
  it('exit 1 and lists new differences (path, old, new)', async () => {
    const r = await exec(['compare', d, '--comparison', 'Strict', '--json', join(dir, 'cmp.json')])
    expect(r.out).toMatch(/User .*1 new/)
    expect(r.out).toContain('  path: "/old/user" → "/new/user"')
    expect(r.code).toBe(1)
    const j = JSON.parse(readFileSync(join(dir, 'cmp.json'), 'utf8'))
    expect(j).toMatchObject({ name: 'Strict', pairs: [{ name: 'User', state: 'new' }, { name: 'Make', state: 'skipped' }] })
    // Ignored ones (a Date header that ticked over between the sides) may be listed too.
    expect(j.pairs[0].differences.filter((x: { state: string }) => x.state !== 'ignored')).toMatchObject([{ path: 'path', kind: 'changed', old: '/old/user', new: '/new/user' }])
    expect(JSON.stringify(j)).not.toContain('"body"') // no payloads in the report
  })
  it('writes are skipped without --allow-writes', async () => {
    let r = await exec(['compare', d, '--comparison', 'Expected'])
    expect(r.out).toMatch(/Make .*skipped \(writes off\)/)
    r = await exec(['compare', d, '--comparison', 'Expected', '--allow-writes'])
    expect(r.out).toContain('  path: "/old/make" → "/new/make"')
    expect(r.code).toBe(1)
  })
  it('a comparison whose folder was deleted fails and says why (it used to pass with 0 pairs)', async () => {
    const r = await exec(['compare', d, '--comparison', 'Gone'])
    expect(r.out).toContain('The folder this comparison runs was deleted.')
    expect(r.code).toBe(1)
  })
  it('per-environment secret', async () => {
    let r = await exec(['compare', d, '--comparison', 'Expected'], { DISPATCH_SECRET_LEGACY__TOKEN: 'o', DISPATCH_SECRET_V2__TOKEN: 'n' })
    expect(r.out).toContain('  who: "o" → "n"')
    expect(r.code).toBe(1)
    // The per-environment form wins over the plain one, which still fills the other side.
    r = await exec(['compare', d, '--comparison', 'Expected'], { DISPATCH_SECRET_LEGACY__TOKEN: 'o', DISPATCH_SECRET_TOKEN: 'x' })
    expect(r.out).toContain('  who: "o" → "x"')
  })
  it('secret values never reach the console or the reports', async () => {
    const env = { DISPATCH_SECRET_LEGACY__TOKEN: 'oldsecret123', DISPATCH_SECRET_V2__TOKEN: 'newsecret456' }
    const r = await exec(['compare', d, '--comparison', 'Expected', '--json', join(dir, 'sec.json'), '--junit', join(dir, 'sec.xml')], env)
    expect(r.out).toContain('  who: "<hidden>" → "<hidden>"')
    for (const text of [r.out, readFileSync(join(dir, 'sec.json'), 'utf8'), readFileSync(join(dir, 'sec.xml'), 'utf8')]) {
      expect(text).not.toContain('oldsecret123'); expect(text).not.toContain('newsecret456')
    }
  })
  it('a token a setup login stores during the run is hidden too', async () => {
    const r = await exec(['compare', d, '--comparison', 'Tokens', '--json', join(dir, 'tok.json'), '--junit', join(dir, 'tok.xml')])
    expect(r.out).toMatch(/Echo .*new/)
    for (const text of [r.out, readFileSync(join(dir, 'tok.json'), 'utf8'), readFileSync(join(dir, 'tok.xml'), 'utf8')]) {
      expect(text).not.toContain('liveoldtok9876'); expect(text).not.toContain('livenewtok9876')
    }
  })
  it('JUnit has one testcase per pair, new differences as failures', async () => {
    await exec(['compare', d, '--comparison', 'Strict', '--junit', join(dir, 'cmp.xml')])
    const x = readFileSync(join(dir, 'cmp.xml'), 'utf8')
    expect(x.match(/<testcase /g)).toHaveLength(2)
    expect(x).toMatch(/<testsuites name="Strict" tests="2" failures="1"/)
    expect(x).toMatch(/<testcase name="User"[^>]*><failure message="1 new difference">path: &quot;\/old\/user&quot; → &quot;\/new\/user&quot;<\/failure>/)
    expect(x).toMatch(/<testcase name="Make"[^>]*><skipped message="writes off"\/>/)
  })
  it('exit 2 for an unknown comparison name', async () => {
    const r = await exec(['compare', d, '--comparison', 'Nope'])
    expect(r.code).toBe(2)
    expect(r.out).toContain('Found: Cookies, Expected, Gone, Strict')
  })
  it("the two sides don't share cookies", async () => {
    const r = await exec(['compare', d, '--comparison', 'Cookies'])
    expect(r.out).toMatch(/Login .*old 200 · new 200/)
    expect(r.out).toContain('  cookie: "<hidden>" → null') // the old side has its login cookie, the new side none; the value itself is hidden
  })
  it('lists the compare command in --help', async () => {
    const r = await exec(['--help'])
    expect(r.out).toContain('  dispatch-run compare <file|folder> [o] compare old and new responses (a saved comparison)')
    expect(r.out).toContain('  DISPATCH_SECRET_<ENV>__<KEY> fills <key> only in environment <ENV> (wins over DISPATCH_SECRET_<KEY>)')
  })
}, 60_000)
