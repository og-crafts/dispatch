import { cookieKey } from './cookies'
import type { Auth, Collection, Environment, Folder, HttpResponse, KV, LogLine, PreparedRequest, RequestDef, Settings, TestResult } from './types'
import { prepare, type PrepareContext } from './prepare'
import { SendError, type SendOptions, type Transport } from './transport'

/** The folder and its parents, nearest first. */
export function folderChain(folders: Folder[], folderId: string | null): Folder[] {
  const chain: Folder[] = []
  const seen = new Set<string>()
  let id = folderId
  while (id && !seen.has(id)) {
    seen.add(id)
    const f = folders.find((x) => x.id === id)
    if (!f) break
    chain.push(f)
    id = f.parentId
  }
  return chain
}

export interface RunContext {
  collection: Collection | null
  folders: Folder[]
  environment: Environment | null
  globals: KV[]
  data?: Record<string, string> | null
  /** Shared across the requests of one run (runner); scripts write here with dx.vars.set. */
  locals?: Map<string, string>
  /** The cookie jar for a request with neither environment nor collection: the one in use when the run started. */
  jar?: string
  /** A jar of its own for this run, whatever the environment (each side of a comparison); wins over the rest. */
  sideJar?: string
  /** Writes (anything but GET and HEAD, browser logins, requests scripts send) are refused: a comparison with writes off. */
  readOnly?: boolean
}

/** Anything but GET and HEAD changes data on the server. */
export const isWriteMethod = (method: string) => !['GET', 'HEAD'].includes(method.toUpperCase())
export const WRITES_OFF = 'Not sent: writes are off for this comparison.'

export interface Execution {
  sent: PreparedRequest
  response: HttpResponse | null
  error: string | null
  tests: TestResult[]
  logs: LogLine[]
  /** The variables when the request started, to tell what its scripts changed. */
  base: { environment: KV[]; collection: KV[]; globals: KV[] }
  /** Variables changed by scripts, to be saved: environment/collection/globals. */
  changes: VariableChanges
  /** dx.next() / dx.stop() (runner): undefined = not called, null = stop. */
  nextRequest?: string | null
  /** A pre-request script threw; the request isn't sent. */
  scriptError?: string
  /** A pre-request script skipped the request. */
  skipped?: boolean
  /** A browser-login run's step results. */
  browser?: import('./browser').BrowserRunResult
  /** HTML from dx.visualize() in a post-response script. */
  visualizer?: { html: string }
  /** Not sent because it would write while writes are off (RunContext.readOnly). */
  writeBlocked?: boolean
  /** OAuth 2 tokens refreshed while sending, to save back to where the auth lives. */
  authUpdate?: { owner: 'request' | 'folder' | 'collection'; id: string; patch: Partial<Auth> }
}

export interface VariableChanges {
  environment: KV[] | null
  collection: KV[] | null
  globals: KV[] | null
}

export const noChanges = (): VariableChanges => ({ environment: null, collection: null, globals: null })

export function sendOptions(req: RequestDef, settings: Settings, signal?: AbortSignal): SendOptions {
  return {
    timeoutMs: req.settings.timeoutMs ?? settings.timeoutMs,
    followRedirects: req.settings.followRedirects ?? settings.followRedirects,
    insecureTls: req.settings.insecureTls ?? settings.insecureTls,
    signal,
    proxyUrl: settings.proxyUrl, proxyBypass: settings.proxyBypass, clientCerts: settings.clientCerts, caCerts: settings.caCerts,
  }
}

export function prepareContext(ctx: RunContext, req: RequestDef): PrepareContext {
  return {
    collection: ctx.collection, environment: ctx.environment, globals: ctx.globals,
    folders: folderChain(ctx.folders, req.folderId), data: ctx.data ?? null, locals: ctx.locals ?? null,
    // Until it's filed (move_request gives the new collection these), a handed copy still resolves its {{variables}}.
    handoff: req.handoff?.variables ?? null,
  }
}

/** Hooks that later steps plug in (scripts, signing, digest). Kept here so the app, runner and CLI share one pipeline. */
export interface Pipeline {
  /** Runs before preparing; may change the request and variables. */
  beforeSend?: (req: RequestDef, ctx: RunContext, out: Execution) => Promise<RequestDef>
  /** Async signing (JWT, AWS SigV4). */
  sign?: (p: PreparedRequest, req: RequestDef, ctx: RunContext, out: Execution) => Promise<PreparedRequest>
  /** Answers auth challenges (Digest) by resending. */
  retry?: (p: PreparedRequest, res: HttpResponse, req: RequestDef, ctx: RunContext, send: (p: PreparedRequest) => Promise<HttpResponse>) => Promise<{ sent: PreparedRequest; response: HttpResponse } | null>
  /** Runs a browser-login request (desktop app and CLI provide it). */
  browser?: (req: RequestDef, ctx: RunContext, out: Execution, signal?: AbortSignal) => Promise<void>
  /** Runs after the response (tests). */
  afterResponse?: (req: RequestDef, ctx: RunContext, out: Execution) => Promise<void>
}

/** Runs one request: hooks, variables, auth, send, tests. Never throws; failures land in `error`. */
export async function execute(req: RequestDef, ctx: RunContext, transport: Transport, sendOpts: SendOptions, pipeline: Pipeline = {}): Promise<Execution> {
  // The jar is settled now: switching environment while this is on its way mustn't move its cookies.
  ctx.jar ??= transport.currentJar?.()
  const opts = { ...sendOpts, jar: sendOpts.jar ?? cookieKey(ctx) }
  const out: Execution = { sent: prepare(req, prepareContext(ctx, req)), response: null, error: null, tests: [], logs: [], changes: noChanges(), base: { environment: ctx.environment?.variables ?? [], collection: ctx.collection?.variables ?? [], globals: ctx.globals } }
  if (req.protocol === 'browser') {
    if (ctx.readOnly) { out.writeBlocked = true; out.error = WRITES_OFF; return out }
    if (!pipeline.browser) { out.error = 'Browser login needs the desktop app or dispatch-run (a web page can’t start a browser).'; return out }
    try { await pipeline.browser(req, ctx, out, opts.signal) } catch (e) { out.error = e instanceof Error ? e.message : String(e) }
    return out
  }
  try {
    const finalReq = pipeline.beforeSend ? await pipeline.beforeSend(req, ctx, out) : req
    if (out.scriptError) throw new SendError(`Not sent: the pre-request script failed. ${out.scriptError}`)
    let sent = prepare(finalReq, prepareContext(ctx, finalReq))
    if (pipeline.sign) sent = await pipeline.sign(sent, finalReq, ctx, out)
    out.sent = sent
    if (ctx.readOnly && isWriteMethod(sent.method)) { out.writeBlocked = true; throw new SendError(WRITES_OFF) }
    if (!sent.url) throw new SendError('Enter a URL to send the request to.')
    try { new URL(sent.url) } catch {
      throw new SendError(sent.unresolved.length
        ? `The URL still has {{${sent.unresolved[0]}}} in it. Pick an environment that defines it, or add it as a variable.`
        : 'That URL isn’t valid.')
    }
    let response = await transport.send(sent, opts)
    if (pipeline.retry) {
      const again = await pipeline.retry(sent, response, finalReq, ctx, (p) => transport.send(p, opts))
      if (again) { out.sent = again.sent; response = again.response }
    }
    out.response = response
    if (pipeline.afterResponse) await pipeline.afterResponse(finalReq, ctx, out)
  } catch (e) {
    if (e instanceof Error && e.name === 'SkipRequest') out.skipped = true
    out.error = e instanceof SendError ? e.message : `The request failed: ${e instanceof Error ? e.message : String(e)}`
  }
  return out
}
