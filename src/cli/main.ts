/**
 * dispatch-run: runs Dispatch (or Postman) collections from the command line, for CI.
 * Uses the same core as the app: variables, auth, scripts and tests, data files, reports, load tests.
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { filesToCollection } from '../core/fileFormat'
import { WORKSPACE_FILE, filesToWorkspace } from '../core/workspaceFiles'
import { VAULT_FILE, applySecrets, deriveKeys, openVault, vaultHeader } from '../core/secretsVault'
import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import vm from 'node:vm'
import { importFileAsync, type ImportResult } from '../core/backup'
import { parseDataFile } from '../core/csv'
import { type RunItem, collectItems, failed, runCollection, toJUnit, toJsonReport } from '../core/runner'
import { runLoad, samplesCsv, verdict } from '../core/load'
import { InlineEngine, scriptPipeline } from '../core/scriptPipeline'
import { CookieTransport, FetchTransport } from '../core/transport'
import { CookieJar } from '../core/cookies'
import { compareToJUnit, compareToJson, differenceLine, pairStateText, runComparison, scrubText } from '../core/compareRun'
import { isSecretName } from '../core/share'
import { authPipeline } from '../core/auth'
import { browserHook, browserJar } from '../core/browserPipeline'
import { nodeLauncher } from '../node/browserLauncher'
import type { Compile } from '../core/scripts'
import { type Environment, type KV, type Settings, defaultSettings, kv } from '../core/types'
import { formatMs } from '../core/format'
import { createServer } from 'node:http'
import { buildRoutes, fillMockBody, matchRoute } from '../core/mock'
import { serveMcp } from './mcpServer'
import { runFlow } from '../core/flows'
import { VERSION } from '../core/version'

const color = process.stdout.isTTY && !process.env.NO_COLOR
const c = (code: number) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s)
const green = c(32), red = c(31), dim = c(2), bold = c(1), yellow = c(33)

const HELP = `dispatch-run ${VERSION} — run API collections from the command line

Usage:
  dispatch-run <file|folder> [options]   run a collection (Dispatch backup, Postman/Insomnia file, a collection folder,
                                         or a workspace folder linked in the desktop app)
  dispatch-run load <file> [options]     load-test a request or a collection
  dispatch-run mock <file> [options]     serve a collection's saved examples (mock server)
  dispatch-run mcp <file|folder> [opts]  serve a collection to AI assistants over MCP (stdio)
  dispatch-run flow <file> [options]     run a flow from a Dispatch backup/export
  dispatch-run compare <file|folder> [o] compare old and new responses (a saved comparison)

Run options:
  -c, --collection <name>      collection to run (default: the only/first one)
  -f, --folder <path>          folder to run, "Parent/Child"; repeat to run a suite
  -e, --env, --environment <name|file>  environment by name (in the file or workspace folder) or an environment file
  -g, --globals <file>         Postman globals or Dispatch backup with globals
      --env-var <key=value>    set a variable (repeatable; wins over the environment)
  -d, --data <file>            CSV or JSON data file: one iteration per row
  -n, --iterations <n>         iterations (default 1, or one per data row)
      --delay <ms>             wait between requests
      --bail                   stop at the first failure
      --timeout <ms>           per-request timeout (default 30000)
  -k, --insecure               accept self-signed TLS certificates
      --no-scripts             don't run pre-request/test scripts
  -r, --reporters <list>       cli,json,junit (default cli)
      --json <path>            where to write the JSON report
      --junit <path>           where to write the JUnit report

Load options:
      --request <name>         request to test (default: every request in order)
  -u, --vus <n>                virtual users (default 10, max 200)
      --duration <time>        e.g. 30s, 2m (default 30s)
      --loops <n>              loops per user instead of a duration
      --ramp-up <time>         time to start all users (default 0)
      --think <ms>             pause after each request
      --p95 <ms>               fail if p95 is above this
      --max-errors <percent>   fail if the error rate is above this
      --min-rps <n>            fail if throughput is below this
      --samples <path>         write every sample as CSV
      --i-have-permission      required: you own the server or may load-test it

Flow options (also -e, -g, --env-var, -k, --timeout, --json from above):
      --flow <name>            flow to run (default: the only/first one); with a workspace folder,
                               dispatch-run <folder> --flow <name> works too

Compare options (also -g, --env-var, -k, --timeout, --json, --junit from above):
      --comparison <name>      comparison to run (default: the only/first one)
      --allow-writes           also run POST, PUT, PATCH, DELETE and browser-login pairs (they change data on both sides)

Secrets in CI (workspace and collection folders keep secret values out of the files):
  DISPATCH_SECRET_<KEY>        fills the secret variable <key> (environments and collection variables). The name is
                               the key in capitals with anything but letters and digits as "_": apiKey → APIKEY,
                               api-key → API_KEY. Wins over the secrets file.
  DISPATCH_SECRET_<ENV>__<KEY> fills <key> only in environment <ENV> (wins over DISPATCH_SECRET_<KEY>)
  DISPATCH_VAULT_PASSPHRASE    opens the folder's encrypted secrets file (secrets.dispatch-vault, from
                               "Sync secrets" in the desktop app)

Mock options:
      --port <n>               port to listen on (default 4319, 127.0.0.1 only)
      --delay <ms>             wait before each response

MCP options (also -e, --env-var, -g, -k, --timeout from above):
      --allow-methods <list>   methods assistants may send, e.g. GET,HEAD (default: all)
  Add to an assistant, e.g. Claude Code:
      claude mcp add dispatch -- dispatch-run mcp ./my-collection -e Prod

Exit code: 0 when everything passed, 1 when a test, request or threshold failed, 2 for usage errors.
`

class Usage extends Error {}

function parseArgs(argv: string[]) {
  const opts: Record<string, string[]> = {}
  const pos: string[] = []
  const alias: Record<string, string> = { c: 'collection', f: 'folder', e: 'environment', env: 'environment', g: 'globals', d: 'data', n: 'iterations', k: 'insecure', r: 'reporters', u: 'vus', h: 'help' }
  const flags = new Set(['bail', 'insecure', 'no-scripts', 'help', 'version', 'i-have-permission', 'allow-writes'])
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('-') || a === '-') { pos.push(a); continue }
    let [name, value] = a.replace(/^--?/, '').split(/=(.*)/s, 2)
    name = alias[name] ?? name
    if (flags.has(name)) { opts[name] = ['true']; continue }
    if (value === undefined) { value = argv[++i]; if (value === undefined) throw new Usage(`--${name} needs a value.`) }
    ;(opts[name] ??= []).push(value)
  }
  return { opts, pos }
}

const one = (o: Record<string, string[]>, k: string) => o[k]?.[o[k].length - 1]
const int = (v: string | undefined, name: string, dflt: number) => {
  if (v === undefined) return dflt
  const n = Number(v)
  if (!Number.isFinite(n) || n < 0) throw new Usage(`--${name} must be a number.`)
  return n
}
const time = (v: string | undefined, name: string, dflt: number) => {
  if (v === undefined) return dflt
  const m = v.match(/^(\d+(?:\.\d+)?)(ms|s|m)?$/)
  if (!m) throw new Usage(`--${name}: use a time like 500ms, 30s or 2m.`)
  return Number(m[1]) * (m[2] === 'm' ? 60_000 : m[2] === 'ms' ? 1 : 1000)
}
const read = (path: string) => { try { return readFileSync(path, 'utf8') } catch { throw new Usage(`Can't read ${path}.`) } }

/** Scripts compile in a separate V8 context (no require/process); collections are your own files. */
const compileInVm: Compile = (code, params) => vm.compileFunction(code, params, { parsingContext: vm.createContext({ atob, btoa, URL, URLSearchParams, TextEncoder, TextDecoder, setTimeout, clearTimeout }) }) as (...args: unknown[]) => unknown

/** The Dispatch files under a folder (relative paths), skipping .git and node_modules. */
function folderFiles(root: string, ours: RegExp) {
  const files: { path: string; text: string }[] = []
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) { if (e.name !== '.git' && e.name !== 'node_modules') walk(join(dir, e.name)); continue }
      if (ours.test(e.name)) files.push({ path: relative(root, join(dir, e.name)).replace(/\\/g, '/'), text: readFileSync(join(dir, e.name), 'utf8') })
    }
  }
  walk(root)
  return files
}

/** CI secrets: the secret variable `key` from DISPATCH_SECRET_<KEY> (exact, or capitals with "_" for anything else). */
export function secretFromEnv(key: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[`DISPATCH_SECRET_${key}`] ?? env[`DISPATCH_SECRET_${key.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`]
}

/** CI secrets for one environment: DISPATCH_SECRET_<ENV>__<KEY>, both names in capitals with "_" for anything else.
 * Lets the two sides of a comparison have different tokens; wins over DISPATCH_SECRET_<KEY>. */
export function secretForEnv(envName: string, key: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const cap = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '_')
  return env[`DISPATCH_SECRET_${cap(envName)}__${cap(key)}`]
}

/**
 * Fills the blank secret values of a workspace or collection folder: first from its encrypted secrets file (with
 * DISPATCH_VAULT_PASSPHRASE), then from DISPATCH_SECRET_<KEY> variables, which win.
 */
async function fillSecrets(root: string, ws: ImportResult) {
  const vaultPath = join(root, VAULT_FILE)
  if (existsSync(vaultPath)) {
    const pass = process.env.DISPATCH_VAULT_PASSPHRASE
    if (!pass) ws.warnings.push(`${VAULT_FILE} found; set DISPATCH_VAULT_PASSPHRASE to use its secret values.`)
    else {
      const text = readFileSync(vaultPath, 'utf8')
      const h = vaultHeader(text)
      if (!h) throw new Usage(`${VAULT_FILE} can’t be read (is it complete?).`)
      let payload
      try { payload = await openVault(text, await deriveKeys(pass, h.kdf.salt, Number(h.kdf.iterations))) } catch (e) { throw new Usage(`${VAULT_FILE}: ${e instanceof Error ? e.message : String(e)} (DISPATCH_VAULT_PASSPHRASE)`) }
      const r = applySecrets(payload, ws.environments, ws.collections)
      ws.environments = ws.environments.map((e) => r.environments.find((x) => x.id === e.id) ?? e)
      ws.collections = ws.collections.map((c) => r.collections.find((x) => x.id === c.id) ?? c)
    }
  }
  const fill = <T extends { variables: KV[] }>(x: T): T => ({ ...x, variables: x.variables.map((v) => { const s = v.secret ? secretFromEnv(v.key) : undefined; return s === undefined ? v : { ...v, value: s } }) })
  ws.environments = ws.environments.map(fill).map((e) => ({ ...e, variables: e.variables.map((v) => { const s = v.secret ? secretForEnv(e.name, v.key) : undefined; return s === undefined ? v : { ...v, value: s } }) }))
  ws.collections = ws.collections.map(fill)
}

async function loadWorkspace(file: string): Promise<ImportResult> {
  try {
    if (statSync(file, { throwIfNoEntry: false })?.isDirectory() && existsSync(join(file, WORKSPACE_FILE))) {
      // A workspace kept as files by the desktop app: its collections, environments and flows.
      const { parse } = await import('yaml')
      const r = filesToWorkspace(folderFiles(file, /(\.req\.yaml|_folder\.yaml|dispatch\.collection\.yaml|\.env\.yaml|\.flow\.yaml|\.compare\.yaml|dispatch\.workspace\.yaml)$/), parse, { collections: [], folders: [], requests: [], environments: [] })
      const ws: ImportResult = { source: 'dispatch', collections: r.collections, folders: r.folders, requests: r.requests, environments: r.environments, flows: r.flows, comparisons: r.comparisons, globals: [], warnings: r.warnings }
      await fillSecrets(file, ws)
      return ws
    }
    if (statSync(file, { throwIfNoEntry: false })?.isDirectory()) {
      // A collection kept as files (dispatch.collection.yaml + *.req.yaml).
      const files: { path: string; text: string }[] = []
      const walk = (dir: string) => {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          if (e.isDirectory()) { if (e.name !== '.git' && e.name !== 'node_modules') walk(join(dir, e.name)); continue }
          if (/(\.req\.yaml|_folder\.yaml|dispatch\.collection\.yaml)$/.test(e.name)) files.push({ path: relative(file, join(dir, e.name)).replace(/\\/g, '/'), text: readFileSync(join(dir, e.name), 'utf8') })
        }
      }
      walk(file)
      const { parse } = await import('yaml')
      const ws = { ...filesToCollection(files, parse), source: 'dispatch' as const } as ImportResult
      await fillSecrets(file, ws)
      return ws
    }
    return await importFileAsync(read(file))
  } catch (e) { throw new Usage(`${file}: ${e instanceof Error ? e.message : String(e)}`) }
}

async function pickEnvironment(ws: ImportResult, spec: string | undefined): Promise<Environment | null> {
  if (!spec) return ws.environments.length === 1 ? ws.environments[0] : null
  const named = ws.environments.find((e) => e.name === spec)
  if (named) return named
  if (!existsSync(spec)) throw new Usage(`No environment named "${spec}"${ws.environments.length ? `. Found: ${ws.environments.map((e) => e.name).join(', ')}` : ''}.`)
  const r = await loadWorkspace(spec)
  if (!r.environments.length) throw new Usage(`${spec} has no environment.`)
  return r.environments[0]
}

function selectItems(ws: ImportResult, collectionName: string | undefined, folders: string[] | undefined): RunItem[] {
  const col = collectionName ? ws.collections.find((x) => x.name === collectionName) : ws.collections[0]
  if (!col) throw new Usage(collectionName ? `No collection named "${collectionName}". Found: ${ws.collections.map((x) => x.name).join(', ') || 'none'}.` : 'The file has no collection.')
  if (!folders?.length) return collectItems(col, null, ws.folders, ws.requests)
  return folders.flatMap((path) => {
    let parent: string | null = null
    for (const part of path.split('/').map((s) => s.trim()).filter(Boolean)) {
      const f = ws.folders.find((x) => x.collectionId === col.id && x.parentId === parent && x.name === part)
      if (!f) throw new Usage(`No folder "${path}" in ${col.name}.`)
      parent = f.id
    }
    return collectItems(col, parent, ws.folders, ws.requests)
  })
}

async function main(argv: string[]): Promise<number> {
  const { opts, pos } = parseArgs(argv)
  if (opts.help || !pos.length) { process.stdout.write(HELP); return pos.length || opts.help ? 0 : 2 }
  if (opts.version) { console.log(VERSION); return 0 }
  const isLoad = pos[0] === 'load'
  const isMock = pos[0] === 'mock'
  const isMcp = pos[0] === 'mcp'
  const isCompare = pos[0] === 'compare'
  // `dispatch-run flow <file>`, or `dispatch-run <workspace-folder> --flow <name>`.
  const isFlow = pos[0] === 'flow' || (!isLoad && !isMock && !isMcp && !isCompare && !!one(opts, 'flow'))
  const file = isLoad || isMock || isMcp || isCompare || pos[0] === 'flow' ? pos[1] : pos[0]
  if (!file) throw new Usage('Give a collection file.')
  const ws = await loadWorkspace(file)
  for (const w of ws.warnings) console.error(yellow(`note: ${w}`)) // stderr: safe in MCP mode too

  if (isMock) {
    const name = one(opts, 'collection')
    const col = name ? ws.collections.find((x) => x.name === name) : ws.collections[0]
    if (!col) throw new Usage(name ? `No collection named "${name}".` : 'The file has no collection.')
    const routes = buildRoutes(col, ws.folders, ws.requests, int(one(opts, 'delay'), 'delay', 0))
    if (!routes.length) throw new Usage(`${col.name} has no saved examples to serve.`)
    const port = int(one(opts, 'port'), 'port', 4319)
    const server = createServer(async (req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Access-Control-Allow-Headers', '*'); res.setHeader('Access-Control-Allow-Methods', '*')
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return }
      const hit = matchRoute(routes, req.method ?? 'GET', req.url ?? '/', Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)])))
      if (hit?.route.delayMs) await new Promise((r) => setTimeout(r, hit.route.delayMs))
      if (!hit) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'No saved example matches this request.', routes: routes.map((r) => `${r.method} ${r.path}`) }, null, 2))
      } else {
        const headers = Object.fromEntries(hit.response.headers.filter(([k]) => !/^(content-length|transfer-encoding|connection)$/i.test(k)))
        res.writeHead(hit.response.status, headers)
        res.end(req.method === 'HEAD' ? undefined : fillMockBody(hit.response.body, hit.params))
      }
      console.log(`${dim(new Date().toLocaleTimeString())} ${req.method} ${req.url} → ${hit ? `${hit.response.status} ${hit.response.name}` : red('404 no match')}`)
    })
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve()) })
    console.log(bold(`Mock of ${col.name} on http://127.0.0.1:${port}`))
    for (const r of routes) console.log(`  ${r.method.padEnd(6)} ${r.path}  ${dim(r.responses.map((x) => x.status).join(', '))}`)
    await new Promise(() => {}) // until Ctrl+C
  }

  let environment = await pickEnvironment(ws, one(opts, 'environment'))
  let globals: KV[] = ws.globals ?? []
  if (one(opts, 'globals')) { const g = await loadWorkspace(one(opts, 'globals')!); globals = g.globals?.length ? g.globals : g.environments[0]?.variables ?? [] }
  const overrides = (opts['env-var'] ?? []).map((p) => { const i = p.indexOf('='); if (i < 1) throw new Usage(`--env-var ${p}: use key=value.`); return kv(p.slice(0, i), p.slice(i + 1)) })
  if (overrides.length) environment = { ...(environment ?? { id: 'cli', name: 'command line', updatedAt: 0, variables: [] }), variables: [...(environment?.variables ?? []).filter((v) => !overrides.some((o) => o.key === v.key)), ...overrides] }
  const data = one(opts, 'data') ? parseDataFile(read(one(opts, 'data')!), one(opts, 'data')) : null

  if (opts.insecure) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
  const settings: Settings = { ...defaultSettings, timeoutMs: int(one(opts, 'timeout'), 'timeout', 30_000), insecureTls: !!opts.insecure }
  // A comparison keeps each side's cookies in a jar of its own; everything else shares one.
  const jars = new Map<string, CookieJar>()
  const keyed = (k?: string) => { let j = jars.get(k ?? ''); if (!j) jars.set(k ?? '', (j = new CookieJar())); return j }
  const transport = new CookieTransport(new FetchTransport(), isCompare ? keyed : new CookieJar())
  const scripts = opts['no-scripts'] ? {} : scriptPipeline({ engine: new InlineEngine(compileInVm), transport, sendOptions: () => ({ timeoutMs: settings.timeoutMs, followRedirects: true, insecureTls: settings.insecureTls }) })
  const pipeline = { ...authPipeline(scripts, transport), browser: browserHook(nodeLauncher, browserJar(transport)) }
  if (isMcp) {
    // Stdout is the protocol channel from here on.
    console.error(`dispatch-run ${VERSION}: serving ${ws.collections[0]?.name ?? file} over MCP (stdio)`)
    await serveMcp({ ws: { ...ws, collections: one(opts, 'collection') ? ws.collections.filter((c) => c.name === one(opts, 'collection')) : ws.collections },
      environment, globals, settings, transport, pipeline, version: VERSION, engine: new InlineEngine(compileInVm),
      allowMethods: (one(opts, 'allow-methods') ?? '').split(',').map((m) => m.trim().toUpperCase()).filter(Boolean) })
    return 0
  }

  if (isCompare) {
    const list = ws.comparisons ?? []
    const name = one(opts, 'comparison')
    const cmp = name ? list.find((x) => x.name === name) : list[0]
    if (!cmp) throw new Usage(name ? `No comparison named "${name}"${list.length ? `. Found: ${list.map((x) => x.name).join(', ')}` : ''}.` : 'The file has no comparisons (use a workspace folder, or export a workspace or backup from Dispatch).')
    // --env-var reaches both sides.
    const environments = overrides.length ? ws.environments.map((e) => ({ ...e, variables: [...e.variables.filter((v) => !overrides.some((o) => o.key === v.key)), ...overrides] })) : ws.environments
    const envName = (id: string | null) => (id ? ws.environments.find((e) => e.id === id)?.name ?? '(deleted environment)' : 'no environment')
    const allowWrites = !!opts['allow-writes']
    // Secret values (filled from DISPATCH_SECRET_*) never reach the console or the reports.
    const known = [...environments.flatMap((e) => e.variables), ...ws.collections.flatMap((c) => c.variables ?? []), ...globals].filter((v) => v.secret || isSecretName(v.key)).map((v) => v.value).filter(Boolean)
    const ro = { known: new Set(known) }
    const learn = (xs: string[]) => { for (const x of xs) ro.known.add(x) }
    console.log(bold(`Comparison: ${cmp.name}`), dim(`old: ${envName(cmp.oldEnvId)}, new: ${envName(cmp.newEnvId)}`))
    if (allowWrites) console.log(yellow(`POST, PUT, PATCH, DELETE and browser logins will create, change or delete data on ${envName(cmp.oldEnvId)}${cmp.oldEnvId === cmp.newEnvId ? '' : ` and on ${envName(cmp.newEnvId)}`}.`))
    const r = await runComparison({ comparison: cmp, collections: ws.collections, folders: ws.folders, requests: ws.requests, environments, globals, settings, allowWrites }, transport, pipeline, {
      onPair: (p, _done, _total, secrets) => {
        learn(secrets)
        const mark = p.state === 'matches' || p.state === 'expected' || p.state === 'setup-ok' ? green('✓') : p.state === 'skipped' ? dim('·') : red('✗')
        console.log(`${mark} ${p.setup ? 'Setup: ' : ''}${p.name} ${dim(p.path)}  ${p.state === 'new' || p.state === 'error' || p.state === 'setup-failed' ? red(pairStateText(p)) : pairStateText(p)}`)
        for (const s of ['old', 'new'] as const) if (p[s].error) console.log(red(`    ${s}: ${scrubText(p[s].error!, ro)}`))
        for (const d of p.differences.filter((x) => x.state === 'new')) console.log(`  ${differenceLine(d, ro)}`)
        if (p.truncated) console.log(dim(`  and ${p.truncated} more`))
      },
    })
    learn(r.secrets)
    if (r.error) console.log(red(scrubText(r.error, ro)))
    for (const s of ['old', 'new'] as const) if (r.setupFailed[s]) console.log(red(`Setup failed on the ${s} side, so its pairs were not sent.`))
    if (one(opts, 'json')) writeFileSync(one(opts, 'json')!, compareToJson(r, cmp.name, ro))
    if (one(opts, 'junit')) writeFileSync(one(opts, 'junit')!, compareToJUnit(r, cmp.name, ro))
    const count = (s: string) => r.pairs.filter((p) => p.state === s).length
    const bad = !!r.error || r.pairs.some((p) => p.state === 'new' || p.state === 'error' || p.state === 'setup-failed')
    console.log(`\n${bad ? red(bold('Different')) : green(bold('Same or expected'))}  ${r.pairs.filter((p) => !p.setup).length} pairs: ${count('matches')} match, ${count('expected')} expected only, ${count('new')} with new differences, ${count('skipped')} skipped, ${count('error')} errors, ${formatMs(r.durationMs)}`)
    return bad ? 1 : 0
  }

  if (isFlow) {
    const name = one(opts, 'flow')
    const flows = ws.flows ?? []
    const flow = name ? flows.find((f) => f.name === name) : flows[0]
    if (!flow) throw new Usage(name ? `No flow named "${name}"${flows.length ? ` (have: ${flows.map((f) => f.name).join(', ')})` : ''}.` : 'The file has no flows (use a workspace folder, or export a workspace or backup from Dispatch).')
    console.log(bold(`Flow: ${flow.name}`))
    const r = await runFlow(flow, { collections: ws.collections, folders: ws.folders, requests: ws.requests, environment, globals, settings }, transport, pipeline,
      new InlineEngine(compileInVm), {
        onStep: (s) => {
          if (s.status === 'running') return
          const mark = s.status === 'ok' ? green('✓') : s.status === 'failed' ? red('✗') : dim('·')
          console.log(`${mark} ${s.label}${s.status_code !== undefined ? ` ${s.status_code < 400 ? green(String(s.status_code)) : red(String(s.status_code))}` : ''}${s.port ? dim(` → ${s.port}`) : ''}  ${dim(s.detail)}`)
          for (const t of s.tests ?? []) console.log(t.passed ? `    ${green('✓')} ${t.name}` : `    ${red('✗')} ${t.name}${t.error ? red(` — ${t.error}`) : ''}`)
        },
      })
    for (const l of r.logs.filter((x) => x.level === 'warn' || x.level === 'error')) console.log(dim(`  ${l.level}: ${l.text}`))
    if (one(opts, 'json')) writeFileSync(one(opts, 'json')!, JSON.stringify({ flow: flow.name, ok: r.ok, error: r.error, durationMs: r.durationMs, steps: r.steps }, null, 2))
    console.log(`\n${r.ok ? green(bold('Passed')) : red(bold('Failed'))}  ${r.steps.length} steps, ${formatMs(r.durationMs)}${r.error ? red(`  ${r.error}`) : ''}`)
    return r.ok ? 0 : 1
  }

  let items = selectItems(ws, one(opts, 'collection'), opts.folder)
  if (!items.length) throw new Usage('Nothing to run: no HTTP requests found.')

  if (isLoad) {
    if (!opts['i-have-permission']) throw new Usage('Load tests need --i-have-permission (you own the server or may load-test it).')
    const name = one(opts, 'request')
    if (name) { items = items.filter((i) => i.request.name === name); if (!items.length) throw new Usage(`No request named "${name}".`) }
    const loops = one(opts, 'loops')
    const thresholds = { p95Ms: one(opts, 'p95') ? int(one(opts, 'p95'), 'p95', 0) : null, errorRatePct: one(opts, 'max-errors') ? int(one(opts, 'max-errors'), 'max-errors', 0) : null, minRps: one(opts, 'min-rps') ? int(one(opts, 'min-rps'), 'min-rps', 0) : null }
    const cfg = {
      items, virtualUsers: int(one(opts, 'vus'), 'vus', 10), rampUpMs: time(one(opts, 'ramp-up'), 'ramp-up', 0),
      mode: loops ? 'iterations' as const : 'duration' as const, durationMs: time(one(opts, 'duration'), 'duration', 30_000), iterations: int(loops, 'loops', 1),
      thinkTimeMs: int(one(opts, 'think'), 'think', 0), runScripts: !opts['no-scripts'], data, environment, collections: ws.collections, folders: ws.folders, globals, settings, thresholds,
    }
    console.log(bold(`Load test: ${items.map((i) => i.request.name).join(' → ')}`), dim(`${cfg.virtualUsers} users, ${cfg.mode === 'duration' ? formatMs(cfg.durationMs) : `${cfg.iterations} loops each`}`))
    let last = 0
    const { stats, samples } = await runLoad(cfg, transport, pipeline, {
      onProgress: (s, active) => { if (process.stdout.isTTY && s.elapsedMs - last > 1000) { last = s.elapsedMs; process.stdout.write(`\r${dim(`${Math.round(s.elapsedMs / 1000)}s  ${active} users  ${s.count} requests  ${s.rps.toFixed(1)}/s  p95 ${s.p95} ms  errors ${s.errorRatePct.toFixed(1)}%`)}   `) } },
    })
    if (process.stdout.isTTY) process.stdout.write('\n')
    console.log(`requests ${bold(String(stats.count))} (${stats.rps.toFixed(1)}/s)   p50 ${stats.p50} ms   p90 ${stats.p90} ms   p95 ${bold(`${stats.p95} ms`)}   p99 ${stats.p99} ms   max ${stats.max} ms`)
    console.log(`errors ${stats.errors ? red(`${stats.errorRatePct.toFixed(2)}%`) : green('0%')}   statuses ${stats.statuses.map(([k, n]) => `${k}×${n}`).join(' ')}`)
    for (const [m, n] of stats.errorMessages.slice(0, 5)) console.log(red(`  ${m} × ${n}`))
    if (one(opts, 'samples')) writeFileSync(one(opts, 'samples')!, samplesCsv(samples))
    if (one(opts, 'json')) writeFileSync(one(opts, 'json')!, JSON.stringify({ stats, thresholds }, null, 2))
    const v = verdict(stats, thresholds)
    for (const ch of v.checks) console.log(ch.passed ? green(`✓ ${ch.label} (${ch.actual})`) : red(`✗ ${ch.label} (${ch.actual})`))
    return v.passed ? 0 : 1
  }

  const reporters = new Set((one(opts, 'reporters') ?? 'cli').split(',').map((s) => s.trim()))
  const cli = reporters.has('cli')
  let lastIt = -1
  const summary = await runCollection({
    items, iterations: one(opts, 'iterations') ? int(one(opts, 'iterations'), 'iterations', 1) : data ? 0 : 1, data,
    delayMs: int(one(opts, 'delay'), 'delay', 0), stopOnFailure: !!opts.bail, environment, collections: ws.collections, folders: ws.folders, globals, settings,
  }, transport, pipeline, {
    onResult: (r) => {
      if (!cli) return
      if (r.iteration !== lastIt) { lastIt = r.iteration; console.log(dim(`\nIteration ${r.iteration + 1}`)) }
      const status = r.skipped ? dim('skipped') : r.status !== null ? (r.status < 400 ? green(String(r.status)) : red(String(r.status))) : red('error')
      console.log(`${failed(r) ? red('✗') : green('✓')} ${r.method.padEnd(6)} ${r.name} ${dim(r.path)}  ${status} ${dim(r.status !== null ? formatMs(r.timeMs) : '')}`)
      if (r.error && !r.skipped) console.log(red(`    ${r.error}`))
      for (const t of r.tests) console.log(t.passed ? `    ${green('✓')} ${t.name}` : `    ${red('✗')} ${t.name}${t.error ? red(` — ${t.error}`) : ''}`)
      for (const l of r.detail.logs.filter((x) => x.level !== 'info')) console.log(dim(`    ${l.level}: ${l.text}`))
    },
  })
  const name = `${basename(file)}${one(opts, 'collection') ? ` / ${one(opts, 'collection')}` : ''}`
  if (reporters.has('json') || one(opts, 'json')) writeFileSync(one(opts, 'json') ?? 'dispatch-report.json', toJsonReport(summary, name))
  if (reporters.has('junit') || one(opts, 'junit')) writeFileSync(one(opts, 'junit') ?? 'dispatch-report.xml', toJUnit(summary, name))
  const bad = summary.testsFailed + summary.failedRequests
  console.log(`\n${bold('Summary')}  ${summary.iterations} iteration${summary.iterations === 1 ? '' : 's'}, ${summary.requests} requests (${summary.failedRequests ? red(`${summary.failedRequests} failed`) : green('0 failed')}${summary.skipped ? `, ${summary.skipped} skipped` : ''}), tests ${green(`${summary.testsPassed} passed`)}${summary.testsFailed ? `, ${red(`${summary.testsFailed} failed`)}` : ''}, avg ${formatMs(summary.avgTimeMs)}, total ${formatMs(summary.durationMs)}${summary.stopped !== 'done' ? yellow(`  (stopped: ${summary.stopped})`) : ''}`)
  return bad ? 1 : 0
}

main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
  console.error(e instanceof Usage ? `dispatch-run: ${e.message}\nRun dispatch-run --help for options.` : e)
  process.exit(e instanceof Usage ? 2 : 1)
})
