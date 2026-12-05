# Comparisons

Moving an API to a new version, a new host or a rewrite? A **comparison** sends the same requests to the old and
the new API and shows how the responses differ, field by field. You decide which differences are expected; from then
on, a rerun shows only the new surprises. It runs in the app and in CI (`dispatch-run compare`).

## Start one

- **Compare with…** on a saved request (its ⋯ menu in the sidebar, or the ⋯ next to the request name) opens a new
  comparison with that request on the old side. Pick the new side: another request, a saved example, a history
  entry, or **Paste JSON…** (a reference response you have, with its status).
- **Comparisons** in the library → **+ New**, then open **Settings** to pick the two environments and which requests
  to compare.

Each side has its own environment. The usual migration is one request run twice: **Legacy** on the old side,
**Platform v2** on the new side, with `{{baseUrl}}` (and tokens) different in each.

## One pair

Press **Compare**. The status line shows both statuses and the counts: *new*, *expected* and *ignored*. Only the
new differences are listed: path, old value, new value, what changed (added, removed, changed, type changed,
renamed, body differs). The two responses are below, side by side, scrolled to the selected difference.

For each new difference:

- **Accept**: this exact change is expected (`"admin"` → `"ADMIN"`). A different value later shows up as new again.
  The ⋯ menu has **Accept for all endpoints** and, inside lists, **Accept for every item** (any value at
  `roles[*]`).
- **Ignore**: this path doesn't matter (timestamps, request ids). **Ignore for all endpoints** in the ⋯ menu.

Expected and ignored differences fold into one line; **Show** lists them with **Undo**. Keyboard: ↑/↓ moves through
the differences, `a` accepts, `i` ignores.

Headers that change on every call (`date`, `etag`, `set-cookie`, request ids, …) are ignored for every pair from
the start; delete those rules in Settings if you want them compared.

**Lists** are compared by position. When the new API returns the same items in another order, add a list key in
Settings (*List path* `items`, *Match items by* `id`): items are then matched by that field, and paths read
`items[id=42].price`. If an item lacks the key, or two items share it, that list falls back to position and the
pair says so.

## Across a collection

In **Settings**, set *Requests to compare* to a collection (and optionally a folder). The comparison becomes a
**report**: one row per request with its state (*matches*, *expected only*, *N new*, *skipped*, *error*), a filter,
**Run** / **Run again** and a summary. Open a row to see that pair, with the run's responses; **← Report** goes back.
An Accept or Ignore counts in the report right away, without running again.

A row's ⋯ menu:

- **Use a different request for the new side…** when the path changed (`/v1/users/42` became `/v2/accounts/42`):
  the pair gets its own new side, and the rules you made for it move along.
- **Run as setup** for a login or a request that creates test data: setup requests run first on each side, whatever
  their method, and aren't compared. The **Setup** group at the top shows each side's status. If setup fails on a
  side (an error or a failing test), that side's pairs aren't sent.

## What each side keeps to itself

The old side and the new side never share anything during a run: each has its own copy of the environment,
collection variables and globals, and its own cookie jar (started from that environment's cookies). A token the old
side logs in with never reaches the new side. An OAuth 2 token that a side refreshes while sending (on a request,
folder or collection) stays with that side for the rest of the run, so a refresh token that the server replaces on
each use isn't spent twice by one side. (Both sides start from the same stored token, so with a single token server
that rotates refresh tokens, give each side its own refresh token through its environment.) Tokens refreshed this way aren't saved after the run (the two sides would each have their
own); the next ordinary send refreshes again.

After the run, each side's environment variables are saved to its own environment (so a refreshed token is kept).
When both sides use the same environment, nothing is saved, because the two would overwrite each other.

## Writes are off by default

A comparison sends GET and HEAD only. Pairs with POST, PUT, PATCH or DELETE (and browser logins) are listed as
*skipped (writes off)*. Turn on **Also run POST, PUT, PATCH, DELETE and browser logins** in Settings only when changing data is fine:
the warning names both environments, and the report repeats it. Setup requests always run.

## Secrets

Values in a comparison (a pasted reference response, an accepted value) are saved with it: in backups, exports and a
linked workspace folder. When one looks like a secret (a field named like `apiKey` or `token`, a JWT, a bearer
token), a notice offers **Ignore this path instead**, which removes the value and ignores the path.

## In CI: `dispatch-run compare`

```
dispatch-run compare <file|folder> [options]
      --comparison <name>      comparison to run (default: the only/first one)
      --allow-writes           also run POST, PUT, PATCH, DELETE and browser-login pairs (they change data on both sides)
  -g, --globals <file>         Postman globals or Dispatch backup with globals
      --env-var <key=value>    set a variable on both sides (repeatable)
  -k, --insecure               accept self-signed TLS certificates
      --timeout <ms>           per-request timeout (default 30000)
      --json <path>            where to write the JSON report (no response bodies)
      --junit <path>           where to write the JUnit report (one test case per pair)
```

The file is a workspace folder linked in the desktop app, or a backup or workspace export. The comparison names its
two environments, so there is no `--env`. The comparison's own writes setting is ignored: in CI writes need
`--allow-writes`.

Secrets: `DISPATCH_SECRET_<KEY>` fills a secret variable everywhere; `DISPATCH_SECRET_<ENV>__<KEY>` fills it only in
the environment `<ENV>` and wins, so the two sides can have different tokens. Both names are in capitals with
anything but letters and digits as `_` (`Platform v2` → `PLATFORM_V2`). `DISPATCH_VAULT_PASSPHRASE` opens the
folder's encrypted secrets file as for other commands.

Output: one line per pair with its state, then each new difference as `path: old → new` (values cut to 80
characters). Secrets never reach the output or the reports: values of fields and headers named like secrets
(`token`, `cookie`, `authorization`, …), anything that looks like a token, and the value of every secret variable,
including one a setup login set during the run (also variables named like `authHeader`, `jwt` or `sid`, and whatever a
request was sent with: its auth credentials, an API key sent in the query, its `Authorization` header), show as `<hidden>`, as do `?key=`, `?code=` and `?sig=` values in
URLs. Variables whose names end in `Url`, `Uri`, `Endpoint` or `Host` hold addresses and aren't hidden. Ignored differences are listed without their
values. Exit code: **0** when every pair matches or differs only as expected (skipped pairs don't fail the
run), **1** for new differences, errors, a failed setup or a deleted collection or folder in the scope, **2** for usage errors such as an unknown comparison
name.

```yaml
# .github/workflows/compare.yml
- run: npx dispatch-run compare ./api-workspace --comparison "Users v2" --junit compare.xml
  env:
    DISPATCH_SECRET_LEGACY__TOKEN: ${{ secrets.LEGACY_TOKEN }}
    DISPATCH_SECRET_PLATFORM_V2__TOKEN: ${{ secrets.V2_TOKEN }}
```
