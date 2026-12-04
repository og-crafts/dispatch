# API compare Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Saved "comparisons" that diff two API responses structurally (by hand, then across a collection, also from the CLI), with ignore rules and accepted differences so reruns show only new surprises.

**Architecture:** A pure diff engine (`src/core/jsonDiff.ts`) and a comparison model + run engine (`src/core/compare.ts`, `src/core/compareRun.ts`) shared by app and CLI. Comparisons are a new saved type stored like flows (IndexedDB store, backups, workspace files, trash, spaces). The UI adds a sidebar tab and one page view with two modes (pair view = layout C, report).

**Tech Stack:** TypeScript, React, vitest + jsdom, IndexedDB (`idb`-style helpers in `db.ts`), `yaml` for workspace files, Node CLI bundle.

**Spec:** `docs/superpowers/specs/2026-12-04-api-compare-design.md` (read it first; this plan implements it).

## Global Constraints

- Commands need `export PATH=~/.local/node/bin:$PATH`. Each PR passes `npm run typecheck`, `npm test` (watch the "Test Files" line) and `npm run build`.
- Commits: `git -c user.name="OG Crafts" -c user.email=ogcrafts20@gmail.com commit`, message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. PR bodies end with `🤖 Generated with [Claude Code](https://claude.com/claude-code)`.
- No merge without the owner's word. Stacked PRs: never delete a base branch that another PR targets.
- UI: tokens only (`--danger`/`--danger-soft` new, `--faint`/`--raised` expected, `--good`/`--good-soft` matches); must work in `dispatch`, `grove`, `grove-classic`, light and dark. Sentence-case labels. A `<select>` gets an `aria-label`.
- Copy never names or compares with another product.
- HTTP and browser requests only (like the Runner). Writes = any method but GET/HEAD; off by default.
- Keep collection order (`collectItems`); never sort runs by name.
- Changelog: no version bump in this work, so no `changelog.json` entry (add with the next bump; note it on the Kan card).

## Review Focus

1. **Huge or deep payloads** (10 MB JSON, 200-level nesting, 50 000-item arrays): the diff must finish, not overflow the stack, and cap its output. Expected: at most `MAX_DIFFERENCES` (1 000) rows plus a `truncated` count. → Task 1 test `caps huge inputs`.
2. **JSON on one side, an HTML error page on the other** (a 502 from a proxy): no crash; a `$status` difference plus one `$body` difference with the line diff. → Task 1 test `mixed json and text`.
3. **`arrayKeys` on an array with duplicate or missing keys**: fall back to by-position for that array and say so (`note`), never drop items. → Task 1 test `array key fallback`.
4. **Keys with dots, brackets, quotes or unicode**: `parsePath(formatPath(segs))` round-trips; rules on such keys match. → Task 1 test `path quoting round-trips`.
5. **A comparison that points at a deleted request or environment**: the pair is *skipped (missing)*, a deleted environment stops the run with a message; no throw. → Task 4 tests `deleted request is skipped` and `deleted environment refuses`.

---

### Task 1: Diff engine

**Files:**
- Create: `src/core/jsonDiff.ts`
- Test: `tests/json-diff.test.ts`

**Interfaces:**
- Consumes: `diffLines`, `DiffLine` from `src/core/diff.ts`.
- Produces:
  ```ts
  export type Json = null | boolean | number | string | Json[] | { [k: string]: Json }
  export type JsonType = 'null' | 'boolean' | 'number' | 'string' | 'array' | 'object'
  export type Segment = string | number | { key: string; value: string }   // key-matched item: items[id=42]
  export function parsePath(p: string): Segment[]
  export function formatPath(s: Segment[]): string
  export interface Payload { status: number; headers: [string, string][]; body: string }
  export type DiffKind = 'added' | 'removed' | 'changed' | 'type' | 'renamed' | 'body'
  export interface Difference { path: string; kind: DiffKind; old?: Json; new?: Json; to?: string; lines?: DiffLine[] }
  export interface DiffResult { differences: Difference[]; truncated: number; notes: string[] }
  export const MAX_DIFFERENCES = 1000
  export function diffPayloads(a: Payload, b: Payload, arrayKeys?: Record<string, string>): DiffResult
  export type Accepted =
    | { change: 'removed' | 'added'; path: string }
    | { change: 'type'; path: string; from: JsonType; to: JsonType }
    | { change: 'renamed'; path: string; to: string }
    | { change: 'changed'; path: string; from: Json; to: Json }
    | { change: 'changed'; path: string; any: true }
  export type Rule = { id: string; pairKey: string | null } & (
    | { kind: 'ignore'; path: string }
    | { kind: 'accept'; accept: Accepted }
    | { kind: 'arrayKey'; path: string; key: string })
  export type DiffState = 'new' | 'expected' | 'ignored'
  export interface Classified extends Difference { state: DiffState; ruleId?: string }
  export function rulesFor(rules: Rule[], pairKey: string): Rule[]
  export function classify(r: DiffResult, a: Payload, b: Payload, rules: Rule[]): Classified[]
  export function matchPath(pattern: string, path: string): boolean
  export const DEFAULT_HEADER_IGNORES: string[]
  ```

Path grammar (fixed here, the spec's examples become these): body paths are dotted from the root (`address.zip`, `roles[0]`, `items[id=42].name`, `["a.b"]` for keys that need quoting, `$` for a non-object root); the status is `$status`; headers are `$headers.<lowercase name>`; a non-JSON body is `$body`. Patterns: `*` = one segment, `[*]` = any index or key-matched item, `**` = any depth.

- [ ] **Step 1: Write the failing tests** in `tests/json-diff.test.ts`:

```ts
const p = (body: unknown, status = 200, headers: [string, string][] = []) => ({ status, headers, body: typeof body === 'string' ? body : JSON.stringify(body) })
const kinds = (a: any, b: any, keys?: Record<string, string>) => diffPayloads(p(a), p(b), keys).differences.map((d) => `${d.kind} ${d.path}`)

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
test('array key fallback', () => {
  const r = diffPayloads(p({ items: [{ id: 1 }, { id: 1 }, {}] }), p({ items: [{ id: 1 }, { id: 1 }, {}] }), { items: 'id' })
  expect(r.differences).toEqual([])
  expect(r.notes[0]).toMatch(/items.*by position/)
})
test('path quoting round-trips', () => {
  for (const s of [['a.b', 0, 'x[y]'], ['"q"', 'ü'], [{ key: 'id', value: '4.2' }]] as Segment[][]) expect(parsePath(formatPath(s))).toEqual(s)
})
test('mixed json and text', () => {
  const r = diffPayloads(p({ ok: true }), p('<html>Bad gateway</html>', 502))
  expect(r.differences.map((d) => d.path)).toEqual(['$status', '$body'])
  expect(r.differences[1].lines!.some((l) => l.type === 'add')).toBe(true)
})
test('caps huge inputs', () => {
  let deep: any = 1; for (let i = 0; i < 200; i++) deep = { n: deep }
  const big = Array.from({ length: 50_000 }, (_, i) => i)
  const r = diffPayloads(p({ deep, big }), p({ deep: { ...deep, m: 1 }, big: big.map((x) => x + 1) }))
  expect(r.differences.length).toBe(MAX_DIFFERENCES)
  expect(r.truncated).toBeGreaterThan(0)
})
test('classify: ignore, accepted change, beyond accepted is new', () => {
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
test('most specific rule wins', () => {
  const a = p({ items: [{ v: 1 }] }), b = p({ items: [{ v: 2 }] })
  const rules: Rule[] = [
    { id: 'any', pairKey: null, kind: 'accept', accept: { change: 'changed', path: 'items[*].v', any: true } },
    { id: 'exact', pairKey: null, kind: 'accept', accept: { change: 'changed', path: 'items[0].v', from: 1, to: 3 } },
  ]
  expect(classify(diffPayloads(a, b), a, b, rules)[0]).toMatchObject({ state: 'new', ruleId: 'exact' })
})
test('matchPath', () => {
  expect(matchPath('*.createdAt', 'order.createdAt')).toBe(true)
  expect(matchPath('**.createdAt', 'a.b[3].createdAt')).toBe(true)
  expect(matchPath('items[*].v', 'items[id=7].v')).toBe(true)
  expect(matchPath('items[*].v', 'items.v')).toBe(false)
})
```

- [ ] **Step 2: Run** `npx vitest run tests/json-diff.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement `src/core/jsonDiff.ts`.** Walk both trees with an explicit stack (no recursion: the 200-deep test and deeper inputs must not overflow). Stop collecting at `MAX_DIFFERENCES`, count the rest in `truncated`. Bodies that don't both parse as JSON → one `$body` difference with `lines: diffLines(a, b)` (none when equal). Headers compare case-insensitively; duplicate header names join with `, `. `classify`: drop rules of another pair (`rulesFor` keeps `pairKey === null` or equal), then for each difference pick the matching rule with the highest specificity (literal segments count 2, `*`/`[*]` 1, `**` 0; ties → ignore over accept). An `accept` matches only when its change matches the difference (`changed` with `from/to` requires deep-equal old/new; `type` requires same types and `String(old) === String(new)` for primitives). Before applying rules, pair each `removed P1` with an `added P2` of deep-equal value when that match is unique on both sides → one `renamed` difference (`path: P1, to: P2, old, new`). An accepted rename P1→P2 also pairs them when the values differ (state `new`). `arrayKey` rules feed `diffPayloads`' `arrayKeys` (the caller passes `Object.fromEntries` of them). `DEFAULT_HEADER_IGNORES` = `$headers.` + `date, age, expires, last-modified, etag, set-cookie, x-request-id, request-id, x-correlation-id, cf-ray, server-timing, content-length, x-amzn-requestid, x-amz-cf-id`.
- [ ] **Step 4: Run** `npx vitest run tests/json-diff.test.ts`. Expected: all pass.
- [ ] **Step 5: Commit** `feat(compare): structural diff engine`.

### Task 2: Comparison model

**Files:**
- Create: `src/core/compare.ts`
- Test: `tests/compare-model.test.ts`

**Interfaces:**
- Consumes: `Rule`, `Accepted`, `Payload`, `Classified` (Task 1); `collectItems` (`runner.ts`); `SECRET_NAME`/`isSecretName` (`share.ts`); `hideInText` (`mcpWorkspace.ts`).
- Produces:
  ```ts
  export type Side =
    | { kind: 'request'; requestId: string }
    | { kind: 'example'; requestId: string; exampleId: string }
    | { kind: 'history'; historyId: string }
    | { kind: 'payload'; status: number; headers: [string, string][]; body: string }
  export interface ExplicitPair { id: string; old: Side; new: Side }
  export interface Comparison {
    id: string; name: string; docs: string; workspaceId?: string; updatedAt: number
    oldEnvId: string | null; newEnvId: string | null
    scope: { collectionId: string; folderId: string | null } | null
    pairs: ExplicitPair[]; rules: Rule[]; setup: string[]; allowWrites: boolean
  }
  export function newComparison(name: string, init?: Partial<Comparison>): Comparison   // rules start with DEFAULT_HEADER_IGNORES as pairKey null
  export interface PlannedPair { key: string; name: string; path: string; old: Side; new: Side; setup: boolean; explicit: boolean }
  export function planPairs(c: Comparison, w: { collections: Collection[]; folders: Folder[]; requests: RequestDef[] }): PlannedPair[]
  export const pairKeyOf = (requestId: string) => `req:${requestId}`
  export function orphanRules(c: Comparison, plan: PlannedPair[]): Rule[]
  export interface SecretHit { where: 'payload' | 'accepted'; pairKey: string | null; path: string }
  export function secretHits(c: Comparison): SecretHit[]
  export function ignoreInstead(c: Comparison, hit: SecretHit): Comparison
  export function acceptFrom(d: Classified, pairKey: string | null, widen?: 'items'): Rule   // builds the matching accept rule for a row
  ```

- [ ] **Step 1: Failing tests** `tests/compare-model.test.ts`:
  - `planPairs: scope in collection order, explicit pair replaces the implicit one, setup marked` — a collection with requests A, folder F{B}, C (sorts interleaved) and an explicit pair `old: request B, new: request B2`: keys are `['req:A', <pairId>, 'req:C']` in that order; `setup: ['A']` makes the first `setup: true`.
  - `planPairs: explicit pairs outside scope are appended; null scope gives only explicit pairs`.
  - `planPairs: skips non-HTTP protocols` (a websocket request in scope isn't planned).
  - `orphanRules: rules of a pair that no longer exists` (rule with `pairKey: 'req:gone'` is listed; `null` never).
  - `secretHits finds secret-named payload fields and tokens in accepted values` — payload body `{"user":{"apiKey":"k1"},"n":1}` → hit `apiKey` path `user.apiKey`; an accepted `changed` with `to: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln'` → hit; plain `{"n":1}` → none.
  - `ignoreInstead removes the value and adds an ignore rule` — after it, `secretHits` is empty, the payload body no longer contains `k1`, and an ignore rule with that path and pairKey exists.
  - `acceptFrom builds the rule the row needs` — for `{kind:'changed', path:'roles[0]', old:'admin', new:'ADMIN'}` → `{change:'changed', from:'admin', to:'ADMIN'}`; with `widen:'items'` the path becomes `roles[*]`; for `type` → `from/to` JSON types; for `renamed` → `{change:'renamed', path, to}`.
- [ ] **Step 2: Run** `npx vitest run tests/compare-model.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `src/core/compare.ts`.** `planPairs` uses `collectItems` for the scope (HTTP/browser only, as it already filters), maps each to `{ key: pairKeyOf(id), old: {kind:'request', requestId}, new: same }`, replaces any whose request id appears on either side of an explicit pair with that pair (at the first such position; key = pair id), then appends the remaining explicit pairs. `secretHits` walks payload JSON (`isSecretName(last key)` or `hideInText(String(value)) !== String(value)`) and accepted `changed.from/to` values. `ignoreInstead` deletes the field from the payload body (re-serialized with 2-space indent) or drops the accepted rule, and adds `{kind:'ignore', path, pairKey}`.
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(compare): comparison model and pairing`.

*(Tasks 1–2 = PR 1, `feature/api-compare` → `main`.)*

### Task 3: Storage, backups, workspace files, workspace state

**Files:**
- Modify: `src/core/db.ts` (version 5, store `comparisons`, `listComparisons`, `putComparison`, `deleteComparison`, `BackupData.comparisons?`, `replaceAll`)
- Modify: `src/core/backup.ts` (`Workspace.comparisons?`, export, import with `fresh()` ids + `origins`, request ids in sides/setup/scope remapped, `Present.comparisons`, `Skipped.comparisons`, `skipPresent`)
- Modify: `src/core/workspaceFiles.ts` (`comparisons/<slug>.compare.yaml` write + read, `WorkspaceRead.comparisons`)
- Modify: `src/ui/useWorkspace.ts` (state like flows: `comparisons`, `allComparisons`, `addComparison`, `updateComparison`, `duplicateComparison`, `removeComparison` with trash, `deletedComparisons` guard, spaces filter, `replaceSpaceContents`, `snapshot`, undo/import paths), `src/ui/linkedDirs.ts` if it lists kinds explicitly, `src/ui/App.tsx` `onImport` counts/skips
- Test: `tests/compare-storage.test.ts`, extend `tests/import-present.test.ts`

**Interfaces:**
- Consumes: `Comparison` (Task 2).
- Produces: `db.listComparisons(): Promise<Comparison[]>`, `db.putComparison(c)`, `db.deleteComparison(id)`; on `WorkspaceApi`: `comparisons: Comparison[]` (active space), `allComparisons`, `addComparison(init: Partial<Comparison> & { name: string }): Promise<Comparison>`, `updateComparison(c: Comparison): Promise<void>`, `duplicateComparison(c): Promise<Comparison>`, `removeComparison(id): Promise<void>`; view kind `{ kind: 'compare'; id: string; pair?: string }`.

- [ ] **Step 1: Failing tests:**
  - `db round-trip and upgrade from v4` (fake-indexeddb as the other db tests use: open a v4 db with a flow, open with the new code, flow still there, comparison put/list/delete works).
  - `backup export/import keeps comparisons and remaps request ids` (export a workspace with a comparison whose explicit pair, setup and scope point at its requests; import → new ids everywhere, sides point at the imported requests).
  - `skipPresent drops a comparison already here` (by origin, as flows).
  - `workspace files round-trip` (`toFiles` → `fromFiles` gives an equal comparison at `comparisons/<slug>.compare.yaml`; two with the same name get distinct slugs).
  - `removeComparison goes to the trash and Undo brings it back` (UI-level with the existing `useWorkspace` test harness used by flow tests).
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement** following each file's flow handling line by line (search `flows`/`Flow` in each file; every place a flow is handled gets the comparison equivalent). Normalize on read: missing arrays → `[]`, missing `allowWrites` → `false`.
- [ ] **Step 4: Run** the tests, then the full suite (other tests snapshot backup shapes). Expected: PASS.
- [ ] **Step 5: Commit** `feat(compare): store comparisons like flows`. *(PR 2, stacked on PR 1.)*

### Task 4: Run engine

**Files:**
- Create: `src/core/compareRun.ts`
- Test: `tests/compare-run.test.ts`

**Interfaces:**
- Consumes: `planPairs`, `Comparison`, `Side`, `PlannedPair` (Task 2); `diffPayloads`, `classify`, `rulesFor`, `Classified`, `Payload` (Task 1); `execute`, `sendOptions`, `RunContext`, `Pipeline` (`runtime.ts`); `HistoryEntry`.
- Produces:
  ```ts
  export type SideName = 'old' | 'new'
  export const isWrite = (method: string) => !['GET', 'HEAD'].includes(method.toUpperCase())
  export interface SideResult { payload: Payload | null; timeMs: number | null; error: string | null; skipped: null | 'writes' | 'missing' | 'setup-failed'; tests: TestResult[]; url: string; method: string }
  export type PairState = 'matches' | 'expected' | 'new' | 'skipped' | 'error' | 'setup-ok' | 'setup-failed'
  export interface PairResult { key: string; name: string; path: string; setup: boolean; explicit: boolean; old: SideResult; new: SideResult; differences: Classified[]; truncated: number; notes: string[]; state: PairState }
  export interface CompareRunConfig {
    comparison: Comparison; collections: Collection[]; folders: Folder[]; requests: RequestDef[]
    environments: Environment[]; globals: KV[]; settings: Settings; history?: HistoryEntry[]
    allowWrites: boolean; only?: string[]                      // pair keys (stage 1 runs one pair; setup still runs)
    jarFor?: (side: SideName) => string                        // cookie jar key per side
  }
  export interface CompareRunResult { pairs: PairResult[]; error: string | null; setupFailed: Record<SideName, boolean>; finalEnvironments: Record<SideName, KV[] | null>; durationMs: number; stopped: 'done' | 'cancelled' }
  export async function runComparison(cfg: CompareRunConfig, transport: Transport, pipeline: Pipeline, hooks?: { onPair?: (r: PairResult, done: number, total: number) => void; signal?: AbortSignal }): Promise<CompareRunResult>
  export function pairState(r: Pick<PairResult, 'old' | 'new' | 'differences' | 'setup'>): PairState
  ```

- [ ] **Step 1: Failing tests** with a fake `Transport` that records `(url, headers, opts.jar)` and answers per host (`old.test` / `new.test`); two environments `Legacy {baseUrl: http://old.test}` and `V2 {baseUrl: http://new.test}`:
  - `same request against two environments; matches`.
  - `variables chain per side and never cross` — setup request `POST {{baseUrl}}/login` whose post-script sets `token` from the body (old answers `"o"`, new `"n"`); then `GET {{baseUrl}}/me` with `Authorization: Bearer {{token}}`: old host saw only `Bearer o`, new host only `Bearer n`; the setup pair's state is `setup-ok` and has no differences.
  - `writes are skipped unless allowed` — a `DELETE` pair → both sides `skipped: 'writes'`, state `skipped`, transport not called for it; with `allowWrites: true` it runs. Setup POSTs run either way.
  - `explicit pair with different paths` — `/v1/users/1` vs `/v2/accounts/1`.
  - `reference payload and example sides don't send` — a payload side makes no transport call; `history` side reads `cfg.history`, a missing one → `skipped: 'missing'`.
  - `deleted request is skipped` and `deleted environment refuses` (`oldEnvId` not in `environments` → `error: 'The environment “…” no longer exists.'`, no sends).
  - `setup failure marks the side` — a setup returning 500 with a failing test → `setupFailed.old === true`, later old sides `skipped: 'setup-failed'`, new side still runs.
  - `each side uses its own jar` — `jarFor` returns `j-old`/`j-new`; every old send has `opts.jar === 'j-old'`, every new `j-new`.
  - `final environments per side` — scripts set `x` on each side → `finalEnvironments.old` has old's value, `.new` new's.
  - `only runs the chosen pair, after setup`.
  - `cancel stops between pairs`.
- [ ] **Step 2: Run** `npx vitest run tests/compare-run.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Two independent state sets (environment clone, collection clones map, globals clone, `locals`) — one per side, created from `cfg`; carry `x.changes` forward exactly as `runCollection` does. Every `execute` call for a side passes `sendOptions(...)` with `jar: cfg.jarFor?.(side)`. Order: setup pairs (old side then new side each, in plan order), then the other pairs (old then new). A request side resolves its method from the stored request before sending, to gate writes. Rules: `rulesFor(c.rules, key)`; `arrayKey` rules → `arrayKeys`. `pairState`: setup → `setup-ok`/`setup-failed`; any side skipped → `skipped`; any side error → `error`; any `new` → `new`; any `expected` → `expected`; else `matches`.
- [ ] **Step 4: Run** the test, then the full suite. Expected: PASS.
- [ ] **Step 5: Commit** `feat(compare): run engine with separate sides`.
- [ ] **Step 6: Independent review** (pipeline rule: tokens and cookies per side). Give a fresh reviewer the diff of this task only and the spec's Running and Secrets sections; fix accepted findings with a test each. *(PR 3, stacked on PR 2.)*

### Task 5: Pair view (stage 1), sidebar tab, "Compare with…"

**Files:**
- Create: `src/ui/CompareView.tsx` (page view: header with two side pickers + environment selects + Compare; difference list; panes), `src/ui/ComparePanes.tsx` (two aligned JSON panes, scroll to a path)
- Modify: `src/ui/Sidebar.tsx` (tab `'comparisons'`, label "Comparisons", list like flows, + New, ⋯ Duplicate/Delete, right-click), `src/ui/Icons.tsx` (a `compare` line icon), `src/ui/App.tsx` (view `compare`; request ⋯ menu and right-click "Compare with…"), `src/ui/useWorkspace.ts` (`runComparisonNow(c, opts: { only?: string[]; allowWrites: boolean }, onPair, signal)`: jars `compare:<runId>:old|new` seeded from each environment's jar and deleted after; saves `finalEnvironments` to each side's environment unless both ids are equal), `src/ui/app.css` (a `.compare` block using tokens)
- Test: `tests/compare-ui.test.tsx`

**Interfaces:**
- Consumes: Tasks 1–4; `ws.addComparison`, `ws.updateComparison`, `ws.runComparisonNow`.
- Produces: `CompareView({ ws, notify, id, pair? })`; `ws.runComparisonNow(c: Comparison, o: { only?: string[]; allowWrites: boolean }, onPair: (r: PairResult) => void, signal?: AbortSignal): Promise<CompareRunResult>`.

Layout C as in the spec's sketch: summary line (status pill, counts by state, Headers ›), the list of *new* rows (path, old, new, kind pill, **Accept** · **Ignore** · ⋯ with "…for all endpoints" and, inside arrays, "…for every item"), one collapsed "N expected · M ignored — show" row with Undo per row when shown, then the panes scrolled to the selected row. Keyboard: ↑/↓ rows, Enter selects, `a` Accept, `i` Ignore. A secret-hit notice above the list with **Ignore this path instead**. The new-side picker offers: a request (search), an example of a request, a history entry, or "Paste JSON" (status, headers, body).

- [ ] **Step 1: Failing tests** (jsdom, fake transport as in other UI tests):
  - `Compare with… opens a comparison with the request on the old side` (request ⋯ → "Compare with…" → view title shows the request; old side shows it; active environment preselected).
  - `paste a reference and compare` (paste `{"a":1}` as new side, Compare → one row `a … changed`).
  - `Accept moves a row to expected and it persists` (Accept on `role` → counts "0 new · 1 expected"; `ws.allComparisons[0].rules` has the accept rule with the pair's key).
  - `Ignore for all endpoints stores pairKey null`.
  - `selecting a row scrolls the panes to it` (the pane line for that path gets `aria-current="true"`).
  - `secret notice offers Ignore this path instead` (pasted `{"apiKey":"k"}` → notice text includes `apiKey`; button removes it).
  - `keyboard: arrows, a and i`.
  - `Comparisons tab lists, renames, duplicates and deletes`.
- [ ] **Step 2: Run** `npx vitest run tests/compare-ui.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement** the components and wiring.
- [ ] **Step 4: Run** the test, the full suite, `npm run typecheck`, `npm run build`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(compare): pair view and Compare with…`.

### Task 6: Report mode (stage 2)

**Files:**
- Modify: `src/ui/CompareView.tsx` (Report mode when `scope` is set or there is more than one pair), create `src/ui/CompareReport.tsx`; comparison settings panel (name, environments, scope picker, allow writes with the warning line naming both environments, the rules list with Delete and orphaned rules)
- Test: `tests/compare-report.test.tsx`

**Interfaces:**
- Consumes: `runComparisonNow`, `PairResult`, `PairState`, `orphanRules`.
- Produces: `CompareReport({ ws, comparison, result, onOpen(pairKey) })`.

Report rows: Setup group first (status per side, no diff), then pairs with state pills (*matches*, *expected only*, *N new*, *skipped (writes off)*, *skipped (missing)*, *error*); filter by state; Run / Run again; a summary line; header line repeats the write warning when writes are on. Opening a row shows the pair view for that pair with Back. A pair's ⋯: "Use a different request for the new side…" (creates an explicit pair), "Run as setup" / "Compare it instead".

- [ ] **Step 1: Failing tests:** `runs a scope and shows states per pair`; `writes off shows skipped and the toggle warns with both environment names`; `Run as setup moves the pair to the Setup group`; `open a pair and go back`; `orphaned rules are listed with Delete`; `filter by state`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the test, full suite, typecheck, build. Expected: PASS.
- [ ] **Step 5: Commit** `feat(compare): report across a collection`. *(Tasks 5–6 = PR 4, stacked on PR 3.)*

### Task 7: CLI `compare`

**Files:**
- Modify: `src/cli/main.ts` (subcommand, help text, per-environment secrets, reporters), `src/core/runner.ts` only if a shared JUnit helper is factored out
- Test: extend `tests/cli.test.ts`

**Interfaces:**
- Consumes: `runComparison` (Task 4), the CLI's existing workspace/backup loading, vault and `DISPATCH_SECRET_*` filling.
- Produces: `dispatch-run compare <file|folder> [--comparison <name>] [--allow-writes] [-g] [--env-var k=v] [-k] [--timeout] [--json <path>] [--junit <path>]`; `export function compareToJUnit(r: CompareRunResult, name: string): string`, `compareToJson(r, name): string` (in `compareRun.ts`).

Help text lines (exact):
```
  dispatch-run compare <file|folder> [o] compare old and new responses (a saved comparison)
Compare options (also -g, --env-var, -k, --timeout, --json, --junit from above):
      --comparison <name>      comparison to run (default: the only/first one)
      --allow-writes           also run POST, PUT, PATCH and DELETE pairs (they change data on both sides)
  DISPATCH_SECRET_<ENV>__<KEY> fills <key> only in environment <ENV> (wins over DISPATCH_SECRET_<KEY>)
```

- [ ] **Step 1: Failing tests** (build and run the real CLI against a local HTTP server on a free port, as `cli.test.ts` does): `exit 0 when only expected differences`; `exit 1 and lists new differences (path, old, new)`; `writes are skipped without --allow-writes`; `per-environment secret` (`DISPATCH_SECRET_LEGACY__TOKEN=o`, `DISPATCH_SECRET_V2__TOKEN=n`, server checks each side got its own); `JUnit has one testcase per pair, new differences as failures`; `exit 2 for an unknown comparison name`; `the two sides don't share cookies` (old sets a cookie, new must not receive it: the CLI's cookie transport becomes keyed per jar).
- [ ] **Step 2: Run** `npx vitest run tests/cli.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** The per-env form: environment name in capitals with anything but letters and digits as `_`, then `__`, then the key in the same form; applied before the plain form so it wins. Console output: one line per pair with its state, then each new difference `  path: old → new` with values cut to 80 characters.
- [ ] **Step 4: Run** `npm run build:cli && npx vitest run tests/cli.test.ts`, then full suite, typecheck, build. Expected: PASS.
- [ ] **Step 5: Commit** `feat(compare): dispatch-run compare`.

### Task 8: Docs and status

**Files:**
- Create: `docs/COMPARE.md` (what it's for, pairing, accepting, setup, writes, CLI with a CI example)
- Modify: `CLAUDE.md` (Layout: `jsonDiff.ts`, `compare.ts`, `compareRun.ts`, `CompareView.tsx`; IndexedDB now v5), `README.md` feature list (one line, problem-led copy)
- Kan: a "API compare" card in Testing with the PR links and "changelog entry with the next version bump".

- [ ] **Step 1:** Write the docs; check every CLI flag in `COMPARE.md` against `--help` output.
- [ ] **Step 2:** `npm test` (the about/changelog tests still pass), commit `docs(compare): guide and status`. *(Tasks 7–8 = PR 5, stacked on PR 4.)*
- [ ] **Step 3: Window check** (`desk window` isn't available on Windows for Dispatch, which isn't on the kit): build the web app, open the compare view with Playwright in both looks, light and dark, and LOOK at the screenshots; write "Windows desktop: not checked" in the PR if it wasn't run in the real app.
