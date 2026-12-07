// Release step 2, part one: push the release branch, open its pull request, wait for CI, merge it.
// Run it on the branch `release/X.Y.Z` after step 1 of docs/RELEASING.md (bump and changelog) is committed:
//
//   node scripts/release-pr.mjs             (or: npm run release:pr)
//   node scripts/release-pr.mjs --dry-run   checks only, changes nothing on GitHub
//   node scripts/release-pr.mjs --note "…"  adds a line at the end of the pull request text
//
// It stops before the tag: tagging publishes a draft release and is its own decision (RELEASING.md step 2).
// Needs git and gh (logged in). Works on Windows, Linux and macOS.
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const releaseBranch = (version) => `release/${version}`
export const prTitle = (version) => `Release ${version}`

/** The pull request text, from the changelog entry the app's About screen shows. */
export function prBody(entry, note) {
  const lines = [`**${entry.title}**`, '', ...entry.changes.map((c) => `- ${c}`), '',
    `Version ${entry.version} (${entry.date}). After the merge: tag \`v${entry.version}\` (docs/RELEASING.md step 2).`]
  if (note) lines.push('', note)
  return lines.join('\n') + '\n'
}

/** What must be true before anything is pushed. Returns the problems, empty when ready. */
export function preflight({ version, branch, dirty, topEntry }) {
  const problems = []
  if (!/^\d+\.\d+\.\d+$/.test(version)) problems.push(`package.json version "${version}" is not a plain X.Y.Z`)
  if (branch !== releaseBranch(version)) problems.push(`on branch "${branch}", expected "${releaseBranch(version)}"`)
  if (dirty) problems.push('uncommitted changes: commit or stash them first')
  if (!topEntry || topEntry.version !== version) problems.push(`the top entry of changelog.json is ${topEntry?.version ?? 'missing'}, expected ${version}`)
  return problems
}

function run(cmd, args, { capture = false, allowFail = false } = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit' })
  if (r.error) throw r.error
  if (r.status !== 0 && !allowFail) {
    if (capture) process.stderr.write(r.stderr || r.stdout || '')
    throw new Error(`${cmd} ${args.join(' ')} failed (exit ${r.status})`)
  }
  return capture ? r.stdout.trim() : r.status
}
const git = (...a) => run('git', a, { capture: true })
const gh = (...a) => run('gh', a, { capture: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main(argv) {
  const dryRun = argv.includes('--dry-run')
  const noteAt = argv.indexOf('--note')
  const note = noteAt >= 0 ? argv[noteAt + 1] : undefined

  const version = JSON.parse(readFileSync('package.json', 'utf8')).version
  const topEntry = JSON.parse(readFileSync('changelog.json', 'utf8')).releases?.[0]
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD')
  const problems = preflight({ version, branch, dirty: git('status', '--porcelain') !== '', topEntry })
  if (problems.length) throw new Error('Not ready:\n- ' + problems.join('\n- '))

  console.log('Checking the version files and the changelog (tests/version, tests/about)…')
  run(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', 'tests/version.test.ts', 'tests/about.test.tsx'])

  git('fetch', 'origin', 'main')
  if (run('git', ['merge-base', '--is-ancestor', 'origin/main', 'HEAD'], { allowFail: true }) !== 0)
    throw new Error(`${branch} doesn't contain the latest origin/main: merge or rebase it first`)

  if (dryRun) {
    console.log(`\nReady. Without --dry-run this pushes ${branch}, opens "${prTitle(version)}", waits for CI and merges it.\n`)
    console.log(prBody(topEntry, note))
    return
  }

  run('git', ['push', '-u', 'origin', branch])
  const head = git('rev-parse', 'HEAD')

  let pr = JSON.parse(gh('pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,url'))[0]
  if (!pr) {
    const dir = mkdtempSync(join(tmpdir(), 'release-pr-'))
    const bodyFile = join(dir, 'body.md')
    writeFileSync(bodyFile, prBody(topEntry, note))
    try { gh('pr', 'create', '--base', 'main', '--head', branch, '--title', prTitle(version), '--body-file', bodyFile) }
    finally { rmSync(dir, { recursive: true, force: true }) }
    pr = JSON.parse(gh('pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,url'))[0]
  }
  console.log(`Pull request #${pr.number}: ${pr.url}`)

  // GitHub takes a moment to register the checks of a new push; `gh pr checks` fails while there are none.
  for (let i = 0; ; i++) {
    const checks = JSON.parse(run('gh', ['pr', 'checks', String(pr.number), '--json', 'name'], { capture: true, allowFail: true }) || '[]')
    if (checks.length) break
    if (i >= 30) throw new Error('No CI checks appeared after 5 minutes; look at the Actions tab')
    await sleep(10_000)
  }
  console.log('Waiting for CI (the desktop builds take a while)…')
  if (run('gh', ['pr', 'checks', String(pr.number), '--watch', '--interval', '30', '--fail-fast'], { allowFail: true }) !== 0)
    throw new Error(`CI failed on #${pr.number}: nothing was merged. Fix it on ${branch} and run this again.`)

  // --match-head-commit: refuse if someone pushed to the branch after the checks we waited for.
  run('gh', ['pr', 'merge', String(pr.number), '--merge', '--match-head-commit', head])
  run('git', ['switch', 'main'])
  run('git', ['pull', '--ff-only', 'origin', 'main'])
  run('git', ['push', 'origin', '--delete', branch], { allowFail: true })
  run('git', ['branch', '-d', branch], { allowFail: true })
  console.log(`\nMerged #${pr.number}. Next, with the owner's OK (docs/RELEASING.md step 2):`)
  console.log(`  git tag -a v${version} -m "Dispatch ${version}" && git push origin v${version}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => { console.error(`\n${e.message}`); process.exit(1) })
}
