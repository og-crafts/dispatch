// Release step 2, part one: push the release branch, open its pull request, wait for CI, merge it.
// Run it on the branch `release/X.Y.Z` after step 1 of docs/RELEASING.md (bump and changelog) is committed:
//
//   node scripts/release-pr.mjs             (or: npm run release:pr)
//   node scripts/release-pr.mjs --dry-run   checks only, changes nothing on GitHub
//   node scripts/release-pr.mjs --note "…"  adds a line at the end of the pull request text
//
// It stops before the tag: tagging publishes a draft release and is its own decision (RELEASING.md step 2).
// Needs git and gh (logged in). Works on Windows, Linux and macOS.
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { git as gitIn, mergeAndSync, pushAndOpenPr, run, waitForChecks } from './lib/github.mjs'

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

const git = (...a) => gitIn(undefined, ...a)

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

  const pr = pushAndOpenPr({ branch, title: prTitle(version), body: prBody(topEntry, note) })
  console.log('The desktop builds take a while.')
  await waitForChecks(undefined, pr.number)
  mergeAndSync(undefined, pr.number, branch)
  console.log(`\nMerged #${pr.number}. Next, with the owner's OK (docs/RELEASING.md step 2):`)
  console.log(`  git tag -a v${version} -m "Dispatch ${version}" && git push origin v${version}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => { console.error(`\n${e.message}`); process.exit(1) })
}
