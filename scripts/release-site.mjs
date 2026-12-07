// After publishing a release (docs/RELEASING.md "After publishing", steps 2 and 3), in one go:
//   1. builds site/release.json from the published GitHub release (sizes, SHA-256 from the API's `digest`),
//   2. builds the web app, the CLI and dispatch.ogcrafts.cloud from a worktree at the tag, with the analytics and
//      error-report keys from the repo variables and VITE_DISPATCH_CHANNEL=release, and publishes it to
//      og-crafts/dispatch-site (what scripts/publish-site.sh does, but from the tag and on any OS),
//   3. commits the same site/release.json to main (pull request, waits for CI, merges),
//   4. bumps Dispatch's version in apps.json of ogcrafts.cloud (og-crafts/site, a sibling folder; pull request,
//      checked with its build.py --strict, merged; its push to main deploys it).
//
//   node scripts/release-site.mjs              (or: npm run release:site) run it on a clean, up-to-date main
//   node scripts/release-site.mjs --dry-run    builds and checks everything, publishes and pushes nothing
//   --home-site <path>   the og-crafts/site checkout (default ../site)
//   --note "…"           a line added to the pull request texts; --trailer "Key: value" a commit trailer
//
// Run it only after the owner has published the release: it refuses a draft, a pre-release, or a release that
// isn't Latest. Needs git, gh (logged in), Node 22 and Python 3.
import { cpSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { commitAndOpenPr, gh, git, mergeAndSync, python, requireClean, run, sleep, waitForChecks } from './lib/github.mjs'

const REPO = 'og-crafts/dispatch'
const SITE_REPO = 'https://github.com/og-crafts/dispatch-site.git'
const SITE_URL = 'https://dispatch.ogcrafts.cloud'

/** The installers the download page lists, in its order. */
export const ASSETS = (v) => [
  { os: 'windows', arch: 'x64', kind: 'Installer (.exe)', name: `Dispatch_${v}_x64-setup.exe` },
  { os: 'windows', arch: 'x64', kind: 'Installer for all users (.msi, needs admin)', name: `Dispatch_${v}_x64_en-US.msi` },
  { os: 'macos', arch: 'Intel and Apple silicon', kind: 'Disk image (.dmg)', name: `Dispatch_${v}_universal.dmg` },
  { os: 'linux', arch: 'x64', kind: 'AppImage', name: `Dispatch_${v}_amd64.AppImage` },
  { os: 'linux', arch: 'x64', kind: 'Debian/Ubuntu (.deb)', name: `Dispatch_${v}_amd64.deb` },
  { os: 'linux', arch: 'x64', kind: 'Fedora/RHEL (.rpm)', name: `Dispatch-${v}-1.x86_64.rpm` },
  { os: 'linux', arch: 'ARM64', kind: 'AppImage', name: `Dispatch_${v}_aarch64.AppImage` },
  { os: 'linux', arch: 'ARM64', kind: 'Debian/Ubuntu (.deb)', name: `Dispatch_${v}_arm64.deb` },
  { os: 'linux', arch: 'ARM64', kind: 'Fedora/RHEL (.rpm)', name: `Dispatch-${v}-1.aarch64.rpm` },
]

/** site/release.json from the GitHub release's assets ({name, size, digest}). Throws if an installer is missing. */
export function releaseJson(version, date, assets) {
  const byName = new Map(assets.map((a) => [a.name, a]))
  return {
    version, date,
    assets: ASSETS(version).map(({ name, ...rest }) => {
      const a = byName.get(name)
      if (!a) throw new Error(`The release has no ${name}`)
      const sha = /^sha256:([0-9a-f]{64})$/.exec(a.digest ?? '')?.[1]
      if (!sha) throw new Error(`No SHA-256 digest for ${name}`)
      return { ...rest, url: `https://github.com/${REPO}/releases/download/v${version}/${name}`,
        size_mb: Math.round((a.size / 1048576) * 10) / 10, sha256: sha }
    }),
  }
}

/** The file as written so far (Python's json.dumps(indent=1)): sizes always with one decimal, e.g. 11.0. */
export const formatReleaseJson = (obj) =>
  JSON.stringify(obj, (k, v) => (k === 'size_mb' ? `@@${v.toFixed(1)}@@` : v), 1).replace(/"@@([\d.]+)@@"/g, '$1') + '\n'

/** apps.json of ogcrafts.cloud with Dispatch's version set, the rest of the file untouched. */
export function bumpAppsJson(text, version) {
  const re = /("id":\s*"dispatch"[\s\S]*?"version":\s*")([^"]*)(")/
  if (!re.test(text)) throw new Error('apps.json: no "version" in the dispatch entry')
  return text.replace(re, `$1${version}$3`)
}

const npm = (cwd, args, env) => run('npm', args, { cwd, env, shell: process.platform === 'win32' })

async function main(argv) {
  const dryRun = argv.includes('--dry-run')
  const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined }
  const note = opt('--note'), trailer = opt('--trailer')
  const root = process.cwd()
  const home = resolve(root, opt('--home-site') ?? '../site')

  const version = JSON.parse(readFileSync('package.json', 'utf8')).version
  const tag = `v${version}`
  const rel = JSON.parse(gh(root, 'release', 'view', tag, '-R', REPO, '--json', 'isDraft,isPrerelease,publishedAt,assets'))
  const latest = JSON.parse(gh(root, 'release', 'view', '-R', REPO, '--json', 'tagName')).tagName
  if (rel.isDraft || rel.isPrerelease) throw new Error(`${tag} is a draft or a pre-release: publish it first`)
  if (latest !== tag) throw new Error(`Latest is ${latest}, not ${tag}`)
  if (!dryRun) { requireClean(root, 'main'); requireClean(home, 'main') }

  const relJson = releaseJson(version, rel.publishedAt.slice(0, 10), rel.assets)
  const relText = formatReleaseJson(relJson)
  console.log(`site/release.json for ${version} (${rel.publishedAt.slice(0, 10)}): ${relJson.assets.length} installers`)

  // 2. Build the site from the tag in a worktree, so main's unreleased changes stay off the public site.
  const wt = join(tmpdir(), `dispatch-site-${version}`)
  run('git', ['worktree', 'remove', '--force', wt], { allowFail: true, capture: true })
  rmSync(wt, { recursive: true, force: true })
  run('git', ['worktree', 'add', '-q', '--detach', wt, tag])
  try {
    writeFileSync(join(wt, 'site/release.json'), relText)
    const env = { VITE_APTABASE_APP_KEY: gh(root, 'variable', 'get', 'APTABASE_APP_KEY'),
      VITE_SENTRY_DSN: gh(root, 'variable', 'get', 'SENTRY_DSN'), VITE_DISPATCH_CHANNEL: 'release' }
    console.log('Building the web app, the CLI and the site at', tag, '…')
    npm(wt, ['ci', '--silent'])
    npm(wt, ['run', 'build', '--silent'], env)
    npm(wt, ['run', 'build:cli', '--silent'], env)
    run(python, ['-X', 'utf8', 'site/build.py', '--strict'], { cwd: wt })

    const pub = join(wt, 'site/.publish')
    run('git', ['clone', '-q', SITE_REPO, pub])
    for (const f of readdirSync(pub)) if (f !== '.git') rmSync(join(pub, f), { recursive: true, force: true })
    cpSync(join(wt, 'site/dist'), pub, { recursive: true })
    // Python on Windows writes the pages with CRLF; commit LF like a Linux build would (no-op on Linux).
    run('git', ['-c', 'core.autocrlf=input', '-c', 'core.safecrlf=false', 'add', '-A'], { cwd: pub })
    const changed = run('git', ['diff', '--cached', '--quiet'], { cwd: pub, allowFail: true }) !== 0
    if (dryRun) {
      console.log(changed ? `\n${git(pub, 'diff', '--cached', '--stat=120')}\nwould be published to dispatch-site.` : '\nThe public site is already up to date.')
    } else if (changed) {
      run('git', ['-c', 'user.name=Omprakash Gautam', '-c', 'user.email=356532942+og-crafterr@users.noreply.github.com',
        'commit', '-q', '-m', `Publish site from dispatch ${tag} (${git(wt, 'rev-parse', '--short', 'HEAD')})`], { cwd: pub })
      run('git', ['push', '-q', 'origin', 'HEAD:main'], { cwd: pub })
      console.log('Published dispatch.ogcrafts.cloud; waiting for it to serve', version, '…')
      await waitForPage(`${SITE_URL}/download/`, `Dispatch_${version}_x64-setup.exe`)
    } else console.log('The public site is already up to date.')
  } finally {
    run('git', ['worktree', 'remove', '--force', wt], { allowFail: true, capture: true })
  }

  const apps = readFileSync(join(home, 'apps.json'), 'utf8')
  const appsNew = bumpAppsJson(apps, version)
  if (dryRun) {
    console.log(`apps.json in ${home}: ${apps === appsNew ? 'already' : 'would be set to'} ${version}.`)
    console.log('\nDry run: nothing was pushed.')
    return
  }

  // 3. The same release.json on main.
  if (readFileSync('site/release.json', 'utf8') !== relText) {
    writeFileSync('site/release.json', relText)
    const branch = `site/release-${version}`
    const pr = commitAndOpenPr({ cwd: root, branch, files: ['site/release.json'], trailer,
      message: `${version} is out: download details`, title: `Site: download details for ${version}`,
      body: `\`site/release.json\` for the published ${tag}, as now served on ${SITE_URL}/download/ (made by \`scripts/release-site.mjs\`).\n${note ? `\n${note}\n` : ''}` })
    await waitForChecks(root, pr.number)
    mergeAndSync(root, pr.number, branch)
  } else console.log('site/release.json on main is already up to date.')

  // 4. ogcrafts.cloud. That repo runs no checks on pull requests, so its own build runs here first.
  if (apps !== appsNew) {
    writeFileSync(join(home, 'apps.json'), appsNew)
    run(python, ['-X', 'utf8', 'build.py', '--strict'], { cwd: home })
    const branch = `dispatch-${version}`
    const pr = commitAndOpenPr({ cwd: home, branch, files: ['apps.json'], trailer, message: `Dispatch ${version}`,
      title: `Dispatch ${version}`, body: `Dispatch ${version} is published: bump its version in \`apps.json\`.\n${note ? `\n${note}\n` : ''}` })
    mergeAndSync(home, pr.number, branch)
    console.log('Merged; the push to main deploys ogcrafts.cloud.')
    await waitForPage('https://ogcrafts.cloud/apps/dispatch/', `version ${version}`)
  } else console.log('ogcrafts.cloud already lists', version)

  console.log(`\nDone. Left: the update proof (RELEASING.md "After publishing" step 4).`)
}

async function waitForPage(url, needle) {
  for (let i = 0; i < 40; i++) {
    try { if ((await (await fetch(url, { cache: 'no-store' })).text()).includes(needle)) { console.log(`${url} shows ${needle}`); return } } catch {}
    await sleep(15_000)
  }
  console.warn(`${url} didn't show ${needle} within 10 minutes: check the Pages deploy`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => { console.error(`\n${e.message}`); process.exit(1) })
}
