// Shared steps of the release scripts (release-pr.mjs, release-site.mjs): run git and gh, open a pull request,
// wait for its CI, merge it. Node only, no dependencies; works on Windows, Linux and macOS.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Runs a command. capture: return its trimmed stdout; allowFail: return the exit code instead of throwing. */
export function run(cmd, args, { capture = false, allowFail = false, cwd, env, shell = false } = {}) {
  const r = spawnSync(cmd, args, { cwd, shell, env: env ? { ...process.env, ...env } : undefined, encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit' })
  if (r.error) throw r.error
  if (r.status !== 0 && !allowFail) {
    if (capture) process.stderr.write(r.stderr || r.stdout || '')
    throw new Error(`${cmd} ${args.join(' ')} failed (exit ${r.status})`)
  }
  if (capture && allowFail) return { code: r.status, out: (r.stdout || '').trim() }
  return capture ? r.stdout.trim() : r.status
}
export const git = (cwd, ...a) => run('git', a, { capture: true, cwd })
export const gh = (cwd, ...a) => run('gh', a, { capture: true, cwd })
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** Python 3: `python` on Windows (uv), `python3` elsewhere. */
export const python = process.platform === 'win32' ? 'python' : 'python3'

/** Fails unless the repo at cwd is on `branch`, has no uncommitted changes and contains origin/<branch>. */
export function requireClean(cwd, branch) {
  const at = git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD')
  if (at !== branch) throw new Error(`${cwd}: on "${at}", expected "${branch}"`)
  if (git(cwd, 'status', '--porcelain') !== '') throw new Error(`${cwd}: uncommitted changes, commit or stash them first`)
  git(cwd, 'fetch', '-q', 'origin', branch)
  run('git', ['merge', '-q', '--ff-only', `origin/${branch}`], { cwd, capture: true })
}

/** Commits the given files on a new branch, pushes it and opens (or reuses) its pull request. */
export function commitAndOpenPr({ cwd, branch, files, message, title, body, trailer }) {
  run('git', ['switch', '-c', branch], { cwd, capture: true })
  run('git', ['add', ...files], { cwd })
  run('git', ['commit', '-q', '-m', message, ...(trailer ? ['--trailer', trailer] : [])], { cwd })
  return pushAndOpenPr({ cwd, branch, title, body })
}

export function pushAndOpenPr({ cwd, branch, title, body }) {
  run('git', ['push', '-q', '-u', 'origin', branch], { cwd })
  const find = () => JSON.parse(gh(cwd, 'pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,url'))[0]
  let pr = find()
  if (!pr) {
    const dir = mkdtempSync(join(tmpdir(), 'release-pr-'))
    const bodyFile = join(dir, 'body.md')
    writeFileSync(bodyFile, body)
    try { gh(cwd, 'pr', 'create', '--base', 'main', '--head', branch, '--title', title, '--body-file', bodyFile) }
    finally { rmSync(dir, { recursive: true, force: true }) }
    pr = find()
  }
  console.log(`Pull request #${pr.number}: ${pr.url}`)
  return pr
}

/** Waits for the pull request's checks; throws if any fails. GitHub takes a moment to register a new push's checks. */
export async function waitForChecks(cwd, number) {
  for (let i = 0; ; i++) {
    const r = run('gh', ['pr', 'checks', String(number), '--json', 'name'], { cwd, capture: true, allowFail: true })
    if (JSON.parse(r.out || '[]').length) break
    if (i >= 30) throw new Error(`No CI checks appeared on #${number} after 5 minutes; look at the Actions tab`)
    await sleep(10_000)
  }
  console.log(`Waiting for CI on #${number}…`)
  if (run('gh', ['pr', 'checks', String(number), '--watch', '--interval', '30', '--fail-fast'], { cwd, allowFail: true }) !== 0)
    throw new Error(`CI failed on #${number}: nothing was merged`)
}

/** Merges with a merge commit (like the other PRs), refusing if the branch moved; then updates local main. */
export function mergeAndSync(cwd, number, branch) {
  const head = git(cwd, 'rev-parse', 'HEAD')
  run('gh', ['pr', 'merge', String(number), '--merge', '--match-head-commit', head], { cwd })
  run('git', ['switch', '-q', 'main'], { cwd })
  run('git', ['pull', '-q', '--ff-only', 'origin', 'main'], { cwd })
  run('git', ['push', '-q', 'origin', '--delete', branch], { cwd, allowFail: true })
  run('git', ['branch', '-q', '-D', branch], { cwd, allowFail: true })
}
