# API compare — design

Date: 2026-12-04. Status: approved by the owner 2026-12-04 (after the builder check); not built.

## Intent

Put two API responses side by side and see exactly how their payloads differ. The driving case is an **API
migration** (old service → new service, v1 → v2): first investigate endpoints by hand, then rerun the whole
check across a collection until the cutover is safe. A side can be a live call or a reference payload.

Success, in the owner's terms: open a migration comparison, press Run, and the report says which endpoints
match, which differ only in ways already accepted, and which have **new** surprises. Nothing but the new
surprises needs attention.

## Goals

- **Stage 1, compare by hand:** pick two sides, see the differences, decide on each one.
- **Stage 2, rerun across a collection:** the same comparison over many endpoint pairs, one report, also
  from the CLI so CI can gate a cutover.
- Differences are **structural** for JSON (by path), not textual.
- Expected differences can be **accepted**, so reruns show only what's new.

## Non-goals

- Comparing non-HTTP protocols (WebSocket, MQTT, gRPC, MCP). HTTP and browser requests only, like the Runner.
- Contract or schema checks (OpenAPI conformance). This compares two actual payloads.
- Performance comparison (timings are shown, never compared or failed on).
- Scheduled comparison runs (later; schedules exist, so it's an easy follow-up).
- Exposing comparisons to AI assistants over MCP (later, through the existing gate and redaction rules).

## Anti-goals (would make it a failure even if it works)

- A report that's always red because of noise (timestamps, request ids). Ignore rules and accepted
  differences exist so a matching migration reads as matching.
- Writing data on two systems without the person knowing (see Write requests).
- Reformatting or key order showing up as differences.
- Secrets leaking: reference payloads and accepted values are user data and may hold tokens.

## Decisions (owner's)

1. Both stages: manual compare first, collection rerun second; built in that order.
2. Pairing: **default = the same request run against two environments** (old, new). **Override = an explicit
   counterpart request** for endpoints whose path or shape changed (`GET /v1/users/{id}` ↔
   `GET /v2/accounts/{id}`); the counterpart is a full request, so method, body, auth and headers may differ.
3. Expected differences are **accepted**, not just ignored: an accepted difference shows as *expected*, and
   anything beyond it is still flagged (if `userId → accountId, same value` is accepted and the value then
   differs, that is *new* again).
4. **Writes are off by default.** GET and HEAD run automatically; POST/PUT/PATCH/DELETE (and any other method) run
   only when turned on for that comparison, and the run says plainly it will create/change/delete data on both
   sides.
5. Result layout **C — list first, payloads on demand**: a list of differences on top (path, old, new, kind,
   Accept · Ignore); selecting a row scrolls two aligned payload panes below to that spot. Expected and ignored
   collapse into one "2 expected · 1 ignored — show" row. (Mockup: `.superpowers/brainstorm/…/compare-layout.html`.)
6. Approach 1 (below): a new saved type, "comparison".
7. **Setup requests.** A comparison can mark requests as *setup* (login, creating a test record). They run
   first on each side, any method, regardless of the write setting, and their responses are not compared.
   Writes stay off for everything compared.
8. **Stored values are written to files as they are, with a warning.** Before a comparison is saved, reference
   payloads and accepted values are scanned with the existing secret detection; if something looks secret,
   Dispatch says so and offers to replace that path with an ignore rule. CI gets exactly what was seen locally.

### Calls made by Claude (owner may override)

- Accept and ignore rules belong to **one pair** by default; a rule can be widened to **all pairs** (useful for
  timestamps). Default header ignores are comparison-wide.
- Accept on a row can be **widened to every item** of an array (`items[*].newField`). With `arrayKeys`, paths
  are written by key (`items[id=42]`). The most specific matching rule wins (exact path over `[*]` over `**`).
- Each side gets **its own temporary cookie jar** for the run. After a run only **environment variables** are
  saved, each side to its own environment; collection variables and globals changed by scripts are not saved.
- CLI secrets per side: `DISPATCH_SECRET_<ENV>__<KEY>` (env name in capitals, non-alphanumerics as `_`, then a
  double underscore) wins over `DISPATCH_SECRET_<KEY>`.
- Within a pair, old runs then new, sequentially.
- `history` sides are stage 1 only; a vanished history entry is reported, not silently skipped.

## Approaches considered

1. **A new saved type, "comparison", stored like Flows.** *(Picked.)* Own IndexedDB store, sidebar tab and view;
   in backups, workspace files and import/export like flows. Structural JSON diff in a new core module; stage 2
   reuses the Runner's ordering and variable chaining (per side); CLI gets `compare`. Most up-front work, but
   fits every decision: saved pairs, accepted differences, a CLI gate.
2. **A "compare" block in Flows.** Reuses the flow editor and runner, but every endpoint pair is hand-wired
   blocks: forty endpoints means forty pairs. Works against "rerun across the collection in one click".
3. **Generate test scripts.** "Accept" writes assertions into the new request's tests. Almost no UI, but a test
   can't hold the old response, so live-vs-live doesn't work, and accepted differences become code.

## The model

A **comparison** (new type, `src/core/compare.ts` for the logic, stored in IndexedDB as a new store, `db.ts`
version bump):

- `id`, `name`, `docs`
- `oldEnvId`, `newEnvId` — the two environments (either may be "no environment")
- `scope` — what stage 2 covers: `{ collectionId, folderId | null } | null` (null = only the explicit pairs)
- `pairs` — explicit pairs: `{ id, old: Side, new: Side }`
- `rules` — ignore rules, accepted differences (below) and array keys, each with a `pairKey` (the pair it
  belongs to) or `null` (all pairs). A pair's key is the explicit pair's id, or `req:<requestId>` for an
  implicit pair built from `scope`. Rules whose pair no longer exists are listed as orphaned in the settings
  (with Delete), never applied elsewhere.
  - ignore: a path pattern never checked, e.g. `*.createdAt`, `meta.requestId`, `headers.date`
  - accepted: an accepted difference
  - arrayKey: for an array path, the key that matches items (`items[] by id`); default is by position
- `setup` — request ids that run first on each side as setup steps (any method), not compared
- `allowWrites` — boolean, default false

A **side** is one of:

- `{ kind: 'request', requestId }` — run live with that side's environment
- `{ kind: 'example', requestId, exampleId }` — a saved example (`RequestDef.examples`)
- `{ kind: 'history', historyId }` — a past response from History (stage 1 only; history is pruned, so a saved
  comparison that points at a vanished entry says so instead of failing silently)
- `{ kind: 'payload', status, headers, body }` — pasted reference JSON, stored in the comparison

How stage 2 builds its list: every HTTP/browser request in `scope`, in collection order (`collectItems`), each as
`old = new = that request` run against `oldEnvId` / `newEnvId` — **unless** an explicit pair names that request
on either side, in which case the pair replaces it. Explicit pairs outside `scope` are appended in their own order.

## The diff

New core module (e.g. `src/core/jsonDiff.ts`), pure, shared by app and CLI.

- Input: two responses (status, headers, body). Output: a list of **differences**, each
  `{ path, kind, old?, new? }`, kind ∈ `added | removed | changed | type` (type = same path, different JSON
  type, e.g. `42` → `"42"`), plus a `renamed` kind produced only by matching an accepted rename.
- Bodies that both parse as JSON compare structurally. Key order and whitespace never count.
- Arrays compare by index unless `arrayKeys` names a key for that path; then items match by key, and unmatched
  items are added/removed.
- Status is its own difference (`$status`); headers compare as a case-insensitive map under `headers.<name>`.
  Headers that differ per call by nature (`date`, `age`, `x-request-id`, `set-cookie`, `etag`, …) are in a
  default ignore list the person can edit.
- Non-JSON bodies (XML, text, HTML, binary) fall back to the existing line diff (`diff.ts`) as one
  `body` difference whose detail is the line diff; ignore and accept still work on it as a whole.
- Path syntax: dotted with `[n]` for indexes, `*` matching one segment and `**` any depth in ignore/accept
  patterns. Keys containing dots or brackets are quoted (`["a.b"]`).

### Each difference ends in one state

- **new** — not ignored, not covered by an accepted difference. Red.
- **expected** — matched by an accepted difference. Dimmed.
- **ignored** — path matches an ignore pattern. Not checked at all; counted only.

### Accepted differences

Created from a row's **Accept**. Each records the path and what was accepted, so a rerun can tell "still the
same expected change" from "something more changed":

- `removed` at path P (accepts that P is gone)
- `added` at path P (accepts that P is new; its value is not checked)
- `type` at P from T1 to T2 (e.g. number → string); the **values** must still match after converting
  (`42` vs `"42"` is expected, `42` vs `"43"` is new)
- `renamed` P1 → P2 with **same value** (a removed P1 and added P2 are paired into one row when their values are
  equal, and offered as "renamed"); if the values later differ, it's new
- `changed` at P from value A to value B — an exact accepted change; any other value is new
  (also offered as "any value" for fields that are expected to differ freely, which is equivalent to ignore but
  still flags removal)

Accept and Ignore are both reversible (Undo on the row; a list of all rules in the comparison's settings).

## Running

- One run per side uses `execute` from `runtime.ts`, like everything else, with that side's environment.
- **Setup first.** The `setup` requests run first, in collection order, on each side (old context, then new
  context), whatever their method. Their responses are not compared; a failing setup request (error or a
  failing test) marks the run *setup failed* for that side, and the report says so at the top.
- **Variables chain per side.** Then stage 2 runs in collection order; a script that sets a token or id on the
  old side sets it in the old side's variable scope only. Two separate run contexts, never shared, so the old
  side's token never reaches the new side. Each context has **its own temporary cookie jar** (seeded from that
  side's environment jar, discarded after the run), so cookies never cross either, even when both sides use the
  same environment or none. After the run, only environment variables are saved, each side's to its own
  environment (merged like the Runner's `mergeVars`); collection variables and globals are not saved. When both
  sides use the same environment, nothing is saved (the two would fight).
- Order within a pair: old then new, sequentially (simpler logs, and dependent setups behave). Pairs run in order.
- **Writes:** with `allowWrites` false, any pair whose old *or* new request isn't GET/HEAD is listed as
  *skipped (writes off)* — not failed. Turning it on shows a one-line warning naming both environments
  ("POST, PUT, PATCH and DELETE will create, change or delete data on Legacy and on Platform v2"), and the
  run header repeats it. Reference-payload sides never send, so a write request vs a pasted payload runs only
  the live side, and still only with writes on.
- A request that errors (no connection, timeout) shows as *error* for that pair, with the message; the run
  continues.

## Screens

**Sidebar tab "Comparisons"** next to Collections, Flows, History, Environments; same list behaviour as Flows
(+ New, rename in place, ⋯ menu with Duplicate/Delete, right-click). Empty state explains it in one sentence.

**Entry points:**
- Request ⋯ menu and right-click → **Compare with…**: a new comparison with that request as the old side, the
  new side empty and focused (pick a request, an example, a history entry, or paste JSON). Defaults: old env =
  the active environment.
- **+ New** in the tab: name, two environments, collection/folder scope.

**Comparison view (opens as a page tab, like Runner):**

```
[ Old: GET /v1/users/42  · Legacy ▾ ]  [ New: GET /v2/accounts/42 · Platform v2 ▾ ]  [Compare]
Status 200 = 200 · 2 new · 2 expected · 1 ignored                               Headers (1) ›
┌──────────────────────────────────────────────────────────────────────────────────────────┐
│ address.zip   "94107"   missing   removed   Accept · Ignore                              │  ← selected
│ roles[0]      "admin"   "ADMIN"   changed   Accept · Ignore                              │
│ 2 expected · 1 ignored — show                                                            │
├─────────────────────────────────────────┬────────────────────────────────────────────────┤
│   "address": {                          │   "address": {                                 │
│     "city": "SF",                       │     "city": "SF"                               │
│ -   "zip": "94107"                      │                                                │
└─────────────────────────────────────────┴────────────────────────────────────────────────┘
```

- With a `scope`, the view has two modes: **Report** (stage 2: one row per pair — *matches*, *expected only*,
  *new differences* (count), *skipped (writes off)*, *error*; filter by state; Run / Run again; summary line)
  and the stage-1 view above when a pair row is opened. Back returns to the report.
- Pair editing: in the report, a pair's ⋯ → "Use a different request for the new side…" creates an explicit
  pair; explicit pairs are marked. The same menu has **Run as setup** (moves it to a "Setup" group at the top
  of the report, shown with its status per side but no diff) and back.
- Rule scope: Accept and Ignore apply to this pair; the row menu also has "…for all endpoints". Accept on a path
  inside an array also offers "…for every item".
- Keyboard: ↑/↓ through difference rows, Enter opens the panes at that row, `a` Accept, `i` Ignore (shown in
  the row's tooltip). Everything reachable without a mouse; selects have `aria-label`s (CLAUDE.md gotcha).
- Look: existing tokens only (`--danger`/`--danger-soft` for new, `--faint`/`--raised` for expected,
  `--good` for matches); works in all three looks, light and dark.

## CLI

```
dispatch-run compare <file|folder> [options]
  --comparison <name>     comparison to run (default: the only/first one)
  --allow-writes          also run POST/PUT/PATCH/DELETE pairs (the comparison's own setting is ignored
                          in the CLI; writes need this flag)
  -e/--env is not used: the comparison names its two environments; secrets come from DISPATCH_SECRET_* and
  DISPATCH_VAULT_PASSPHRASE as for other commands, and DISPATCH_SECRET_<ENV>__<KEY> fills <key> only in the
  environment <ENV> (wins over DISPATCH_SECRET_<KEY>), so the two sides can have different tokens. Also -g, --env-var (applies to both sides), -k, --timeout,
  --json <path>, --junit <path> (one test case per pair; new differences are failures).
Exit code: 0 when nothing is new (matches, expected, ignored, skipped), 1 when any pair has a new difference or
an error, 2 for usage errors.
```

Works on a Dispatch backup/export and on a linked workspace folder, like `flow`. The CLI's console output lists
each pair with its state, then each new difference (path, old, new), values cut to a sensible length.

## Storage and files

- IndexedDB: new store `comparisons`, `db.ts` version bump, records normalized on read like the others.
- Backups (`backup.ts`): `comparisons` alongside `flows`; import/export and `skipPresent` origins handled like
  flows (request ids remapped).
- Workspace files (`workspaceFiles.ts`): `comparisons/<slug>.compare.yaml`.
- Duplicate of a collection/request: comparisons are not copied with it (they reference ids, they aren't part of
  the collection).
- Deleting a request referenced by a comparison: the pair shows "request deleted" and is skipped; nothing else
  breaks.

## Secrets

Reference payloads and accepted `changed` values are stored data and may contain tokens or personal data.

- They are written to linked folders **as they are** (CI needs them). The folder format does not scrub request
  bodies or examples today, so this is new: when a payload side is pasted or a difference accepted, the values
  are scanned with the existing detection (the `Sanitizer` patterns in `share.ts` / `hideInText` in
  `mcpWorkspace.ts`: secret-named fields, JWTs, bearer/AWS keys). A hit shows a notice on the comparison
  ("`auth.token` looks like a secret and will be saved in the workspace folder") with **Ignore this path
  instead**, which removes the value and adds an ignore rule.
- In IndexedDB and backups, comparisons are stored like flows (not sealed); the notice above is the guard.
- The diff view and the CLI output show response values as-is locally (the person's own data); the CLI masks
  values of secret-named variables as it already does in its logs.
- Comparisons are not offered to AI assistants in this version.

## Build order

1. `jsonDiff.ts` (diff, states, path patterns, accepted rules) with thorough unit tests — the heart, no UI.
2. Comparison type, storage, backup, workspace files.
3. Stage 1 view (layout C) + "Compare with…" + sidebar tab.
4. Stage 2: run engine (two run contexts, write gating), Report mode.
5. CLI `compare`, JSON/JUnit output.
6. Changelog entry, docs page.

Each step is a PR with tests first (desktop pipeline). Step 4 touches variable scopes and secrets (tokens per
side): it gets the independent review.

## Left to the builder

- Exact names of types and modules; the YAML shape of `.compare.yaml`.
- The default header ignore list's exact contents.
- How "renamed" pairing chooses when several removed/added paths have equal values (suggest: only offer a rename
  when the match is unique).
- Size limits for very large payloads (the line diff already has `MAX_CELLS`; pick a similar guard).
