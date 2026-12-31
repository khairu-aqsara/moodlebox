import { promises as fs } from 'fs'
import { join } from 'path'
import log from 'electron-log'
import { readInstalledRelease } from './installed-release'
import { resolveBranch, resolveLatestTags, runGitInContainer, runSiteGit } from './git-service'
import { addOnFolders, isGitSite } from './git-update'
import { buildLabels, fetchBuild, readInstalledBuild, type MoodleBuild } from './moodle-build'
import { isOldSite } from './old-site'
import { compareVersions } from './site-version'
import { readSnapshot, runProjectShell, snapshotSize } from './snapshot'

/** What the user should know before starting the update. */
interface SiteDetails {
  /** Unknown when a large site takes too long to measure */
  snapshotBytes?: number
  switchesToGit: boolean
  /** When the snapshot that the update replaces was saved */
  replaces?: string
  /** For an upgrade: the site's add-on folders, unless they could not be listed */
  addOns?: string[]
}

interface NewerVersion {
  version: string
  release: string
  lts: boolean
  /** The build to install, for a development version */
  commit?: string
}

/** The newer versions for a site on the highest point release of its own version. */
export interface Upgrades extends SiteDetails {
  /** For a site from MoodleDocks 1.2.6 or earlier */
  updatesDocker?: boolean
  versions: NewerVersion[]
}

export type UpdateCheck =
  | ({
      status: 'available'
      installed: string
      latest: string
      branch: string
      commit?: string
    } & SiteDetails)
  | {
      status: 'current'
      installed: string
      latest: string
      branch: string
      upgrades?: Upgrades
    }
  | { status: 'weekly'; installed: string }
  | { status: 'no-docker' | 'unreachable' }
  | { status: 'failed'; message: string }

// "5.3", "5.3.1" or the weekly build "5.3.1+". Development versions ("6.0dev") don't match.
const STABLE_RELEASE = /^(\d+\.\d+)(?:\.(\d+))?\+?$/

/**
 * Compares the installed release with the latest tag of the same branch. A weekly build counts
 * as its point release, so 5.3.1+ is behind 5.3.2 and 5.3.2+ is not.
 */
export function compareReleases(
  installed: string,
  latestTag: string
): { latest: string; updateAvailable: boolean } {
  const installedPatch = Number(STABLE_RELEASE.exec(installed)?.[2] ?? 0)
  const latestPatch = Number(latestTag.slice(latestTag.lastIndexOf('.') + 1))
  return {
    // Moodle calls the first release "5.3", while its tag is v5.3.0.
    latest: latestTag.replace(/^v/, '').replace(/^(\d+\.\d+)\.0$/, '$1'),
    updateAvailable: latestPatch > installedPatch
  }
}

const CANCELLED = 'The check was cancelled.'

/** Long enough for a slow connection; a check normally takes a second or two. */
const CHECK_TIMEOUT_SECONDS = 60

type TagResolver = (
  projectPath: string,
  versions: string[],
  signal: AbortSignal
) => Promise<Record<string, string>>

const resolveTagsWithLimits: TagResolver = (projectPath, versions, signal) =>
  resolveLatestTags(projectPath, versions, (path, args, onOutput) =>
    runGitInContainer(path, args, onOutput, signal)
  )

type SiteReader = (
  projectPath: string,
  signal: AbortSignal,
  withAddOns: boolean
) => Promise<SiteDetails>

/** The versions that a site on this branch and release can be upgraded to, in order. */
type NewerVersions = (branch: string, installed: string) => StableVersion[]

interface StableVersion {
  version: string
  lts: boolean
}

/** Moodle's main branch, for a site that is on it or can be upgraded to it. */
export interface DevelopmentOptions {
  version: string
  branch: string
  upgradeFrom?: string
  /** The site is on this version */
  installed: boolean
  /** The stable versions from this one on, which a site on main could move to */
  stableFrom: (branch: string) => StableVersion[]
}

interface BuildLookup {
  /** The newest build of a branch */
  latest: (
    projectPath: string,
    branch: string,
    signal: AbortSignal
  ) => Promise<MoodleBuild & { commit: string }>
  ofTag: (tag: string, signal: AbortSignal) => Promise<MoodleBuild>
}

const buildsOnGitHub: BuildLookup = {
  latest: async (projectPath, branch, signal) => {
    const commit = await resolveBranch(projectPath, branch, (path, args, onOutput) =>
      runGitInContainer(path, args, onOutput, signal)
    )
    return { commit, ...(await fetchBuild(commit, signal)) }
  },
  ofTag: fetchBuild
}

const usesOldSetup = (projectPath: string): Promise<boolean> =>
  fs.readFile(join(projectPath, 'docker-compose.yml'), 'utf8').then(isOldSite, () => false)

const DETAILS_TIMEOUT_MS = 20_000

/** Details are only information, so a site that is slow to read can still be updated. */
export async function optional<T>(
  projectPath: string,
  timeoutMs: number,
  read: (limit: AbortSignal) => Promise<T>
): Promise<T | undefined> {
  try {
    return await read(AbortSignal.timeout(timeoutMs))
  } catch (error) {
    log.warn(`Could not read the details of ${projectPath}: ${error}`)
    return undefined
  }
}

const readSiteDetails: SiteReader = async (projectPath, signal, withAddOns) => {
  const [snapshotBytes, isGit] = await Promise.all([
    optional(projectPath, DETAILS_TIMEOUT_MS, (limit) =>
      snapshotSize(projectPath, (path, script) =>
        runProjectShell(path, script, AbortSignal.any([signal, limit]))
      )
    ),
    isGitSite(projectPath, (path, args, onOutput) => runSiteGit(path, args, onOutput, signal))
  ])
  const replaces = (await readSnapshot(projectPath))?.createdAt
  if (!isGit || !withAddOns) return { snapshotBytes, switchesToGit: !isGit, replaces }
  const addOns = await optional(projectPath, DETAILS_TIMEOUT_MS, (limit) =>
    addOnFolders(projectPath, (path, args, onOutput) =>
      runSiteGit(path, args, onOutput, AbortSignal.any([signal, limit]))
    )
  )
  return { snapshotBytes, switchesToGit: false, replaces, addOns }
}

// git starts every HTTPS failure with "unable to access", also certificate and server errors,
// so only the part that names a connection problem counts.
const NO_CONNECTION =
  /could not resolve (host|proxy)|failed to connect|couldn't connect|connection (timed out|refused|reset)|network is unreachable/i

interface RunningCheck {
  cancel: () => void
  done: Promise<UpdateCheck>
}
const runningChecks = new Map<string, RunningCheck>()

/** Stops a site's running check and waits until its container is gone. */
export async function cancelUpdateCheck(projectPath: string): Promise<void> {
  const check = runningChecks.get(projectPath)
  check?.cancel()
  await check?.done
}

/**
 * Looks up the latest point release for a site. It only reads: the site stays as it is.
 * A site has one check at a time, so a new check first stops the one before it.
 */
export async function checkForUpdate(
  projectPath: string,
  isDockerRunning: () => Promise<boolean>,
  resolveTags: TagResolver = resolveTagsWithLimits,
  readSite: SiteReader = readSiteDetails,
  newer: NewerVersions = () => [],
  development?: DevelopmentOptions,
  builds: BuildLookup = buildsOnGitHub
): Promise<UpdateCheck> {
  const previous = runningChecks.get(projectPath)
  previous?.cancel()
  const controller = new AbortController()
  const done = Promise.resolve(previous?.done).then(() =>
    runCheck(
      { projectPath, isDockerRunning, resolveTags, readSite, newer, development, builds },
      controller.signal
    )
  )
  const check = { cancel: () => controller.abort(), done }
  runningChecks.set(projectPath, check)
  try {
    return await done
  } finally {
    if (runningChecks.get(projectPath) === check) runningChecks.delete(projectPath)
  }
}

interface CheckInput {
  projectPath: string
  isDockerRunning: () => Promise<boolean>
  resolveTags: TagResolver
  readSite: SiteReader
  newer: NewerVersions
  development?: DevelopmentOptions
  builds: BuildLookup
}

/** The upgrade to main, if a site on a stable release can take it. */
async function upgradeToMain(
  { projectPath, development, builds }: CheckInput,
  installed: string,
  cancelled: AbortSignal
): Promise<NewerVersion | undefined> {
  if (!development || compareVersions(installed, development.upgradeFrom ?? '0') < 0) return
  try {
    const signal = AbortSignal.any([cancelled, AbortSignal.timeout(DETAILS_TIMEOUT_MS)])
    const site = await readInstalledBuild(projectPath)
    const latest = await builds.latest(projectPath, development.branch, signal)
    if (!site || latest.version <= site.version) return
    const { version } = development
    return { version, release: latest.release, lts: false, commit: latest.commit }
  } catch (error) {
    // The stable versions are still worth showing.
    cancelled.throwIfAborted()
    log.warn(`Could not look up Moodle ${development.version}: ${error}`)
    return
  }
}

/**
 * A site on main can take the newest build of main, or move to a stable version that came out
 * after its own build. Moodle can't go back from a build that is newer than the stable version.
 */
async function checkMain(
  { projectPath, resolveTags, readSite, builds }: CheckInput,
  development: DevelopmentOptions,
  site: MoodleBuild,
  signal: AbortSignal
): Promise<UpdateCheck> {
  const number = /^\d+\.\d+/.exec(site.release)?.[0]
  const candidates = number ? development.stableFrom(number) : []
  // One after the other, so that a check that fails leaves no container behind
  const main = await builds.latest(projectPath, development.branch, signal)
  const names = candidates.map(({ version }) => version)
  const tags = names.length > 0 ? await resolveTags(projectPath, names, signal) : {}
  const versions: NewerVersion[] = []
  for (const { version, lts } of candidates) {
    const tag = tags[version]
    if (!tag || (await builds.ofTag(tag, signal)).version <= site.version) continue
    versions.push({ version, release: compareReleases(version, tag).latest, lts })
  }

  const [installed, latest] = buildLabels(site, main)
  const { version, branch } = development
  const { commit } = main
  const isNewer = main.version > site.version
  if (versions.length > 0) {
    if (isNewer) versions.push({ version, release: latest, lts: false, commit })
    const upgrades = { versions, ...(await readSite(projectPath, signal, true)) }
    return { status: 'current', installed, latest, branch, upgrades }
  }
  if (!isNewer) return { status: 'current', installed, latest: installed, branch }
  const details = await readSite(projectPath, signal, false)
  return { status: 'available', installed, latest, branch, commit, ...details }
}

async function runCheck(input: CheckInput, cancelled: AbortSignal): Promise<UpdateCheck> {
  const { projectPath, isDockerRunning, resolveTags, readSite, newer, development } = input
  let timedOut = AbortSignal.timeout(CHECK_TIMEOUT_SECONDS * 1000)
  let signal = AbortSignal.any([cancelled, timedOut])
  try {
    const installed = (await readInstalledRelease(projectPath))?.release
    if (!installed) {
      return { status: 'failed', message: 'The installed Moodle release could not be read.' }
    }
    if (development?.installed) {
      const site = await readInstalledBuild(projectPath)
      if (!site) throw new Error('The installed Moodle version could not be read.')
      if (!(await isDockerRunning())) return { status: 'no-docker' }
      const result = await checkMain(input, development, site, signal)
      cancelled.throwIfAborted()
      return result
    }
    const branch = STABLE_RELEASE.exec(installed)?.[1]
    if (!branch) {
      return {
        status: 'failed',
        message: `Moodle ${installed} is a development version, which has no point releases.`
      }
    }
    if (!(await isDockerRunning())) return { status: 'no-docker' }
    if (cancelled.aborted) return { status: 'failed', message: CANCELLED }

    // A weekly build has no tag to upgrade from.
    const targets = installed.endsWith('+') ? [] : newer(branch, installed)
    const versions = [branch, ...targets.map(({ version }) => version)]
    const tags = await resolveTags(projectPath, versions, signal)
    if (!tags[branch]) throw new Error(`No stable release found for Moodle ${branch} on GitHub`)
    const { latest, updateAvailable } = compareReleases(installed, tags[branch])
    if (!updateAvailable) {
      const current = { status: 'current' as const, installed, latest, branch }
      const released = targets.filter(({ version }) => tags[version])
      const main = installed.endsWith('+')
        ? undefined
        : await upgradeToMain(input, installed, cancelled)
      if (released.length === 0 && !main) return current
      if (development) {
        // The lookup of main can use up the time, but the stable versions are already known.
        timedOut = AbortSignal.timeout(CHECK_TIMEOUT_SECONDS * 1000)
        signal = AbortSignal.any([cancelled, timedOut])
      }
      const upgrades = {
        versions: [
          ...released.map(({ version, lts }) => ({
            version,
            release: compareReleases(version, tags[version]).latest,
            lts
          })),
          ...(main ? [main] : [])
        ],
        ...(await readSite(projectPath, signal, true)),
        ...((await usesOldSetup(projectPath)) && { updatesDocker: true })
      }
      cancelled.throwIfAborted()
      return { ...current, upgrades }
    }
    // A weekly build has no tag, so there is no release to compare its code with.
    if (installed.endsWith('+')) return { status: 'weekly', installed }
    return {
      status: 'available',
      installed,
      latest,
      branch,
      ...(await readSite(projectPath, signal, false))
    }
  } catch (error) {
    if (cancelled.aborted) return { status: 'failed', message: CANCELLED }
    const message = error instanceof Error ? error.message : String(error)
    log.warn(`Update check failed for ${projectPath}: ${message}`)
    if (timedOut.aborted) {
      return { status: 'failed', message: `No answer within ${CHECK_TIMEOUT_SECONDS} seconds.` }
    }
    if (NO_CONNECTION.test(message)) return { status: 'unreachable' }
    return { status: 'failed', message }
  }
}
