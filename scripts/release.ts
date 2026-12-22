// prepares a release: checks that the checkout is the main branch as it is on origin, runs
// `bun run verify`, sets the new version in package.json, commits that as
// `chore(release): vX.Y.Z` and tags the commit with the release notes as the message of the tag.
// the notes are made from the conventional commits since the release before, or since the ref
// that --notes-from names. they say what the `RELEASE NOTE:` of a commit says, and its subject if
// it has none.
//
// nothing leaves the machine: the script neither pushes nor publishes, and ends by printing the
// commands that push. pushing the tag is what starts .github/workflows/release.yml, which
// publishes to npm. with --dry-run it changes nothing at all and prints what it would do.
//
//   bun run release <patch|minor|major|prerelease|x.y.z> [--notes-from <ref>] [--dry-run]
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// ---- versions

export interface Version {
  major: number;
  minor: number;
  patch: number;
  /** the parts behind the dash, e.g. `['alpha', 0]` for `1.2.3-alpha.0`. empty for a release. */
  prerelease: (string | number)[];
}

const BUMPS = ['patch', 'minor', 'major', 'prerelease'] as const;
export type Bump = (typeof BUMPS)[number];

/** the version the text stands for, with or without a leading `v`. undefined if it is no version. build metadata is not accepted. */
export function parseVersion(text: string): Version | undefined {
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(text.trim());
  if (!match) {
    return undefined;
  }

  const prerelease = (match[4] ?? '')
    .split('.')
    .filter((part) => part !== '')
    .map((part) => (/^\d+$/.test(part) ? Number(part) : part));
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease };
}

export function formatVersion(version: Version): string {
  const release = version.major + '.' + version.minor + '.' + version.patch;
  return version.prerelease.length ? release + '-' + version.prerelease.join('.') : release;
}

/** negative if a comes before b, positive if after, 0 if they are the same: the order semver defines */
export function compareVersions(a: Version, b: Version): number {
  for (const part of ['major', 'minor', 'patch'] as const) {
    if (a[part] !== b[part]) {
      return a[part] - b[part];
    }
  }

  // a release comes after its prereleases
  if (!a.prerelease.length || !b.prerelease.length) {
    return (a.prerelease.length ? 0 : 1) - (b.prerelease.length ? 0 : 1);
  }

  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
    const x = a.prerelease[i];
    const y = b.prerelease[i];
    if (x === undefined || y === undefined) {
      // the shorter one comes first
      return x === undefined ? -1 : 1;
    }
    if (x === y) {
      continue;
    }
    if (typeof x === 'number' && typeof y === 'number') {
      return x - y;
    }
    // numbers come before text
    if (typeof x === 'number' || typeof y === 'number') {
      return typeof x === 'number' ? -1 : 1;
    }
    return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * The version that follows the current one, the way `npm version` counts:
 *
 * - `patch`, `minor`, `major`: the next release. A prerelease of that very release becomes the
 *   release, so `1.3.0-alpha.0` becomes `1.3.0` with `patch` and with `minor`.
 * - `prerelease`: the last number of the prerelease is raised (`1.3.0-alpha.0` to `1.3.0-alpha.1`),
 *   and a release becomes the first prerelease of its next patch (`1.2.3` to `1.2.4-0`).
 * - a version: that version, which has to come after the current one.
 *
 * Throws an error that says what is wrong with the request.
 */
export function nextVersion(current: string, release: string): string {
  const from = parseVersion(current);
  if (!from) {
    throw new Error('the current version ' + JSON.stringify(current) + ' is no version of the form x.y.z or x.y.z-pre.n');
  }

  if (!(BUMPS as readonly string[]).includes(release)) {
    const to = parseVersion(release);
    if (!to) {
      throw new Error(JSON.stringify(release) + ' is neither ' + BUMPS.join(', ') + ' nor a version of the form x.y.z or x.y.z-pre.n');
    }
    if (compareVersions(to, from) <= 0) {
      throw new Error('the version ' + formatVersion(to) + ' does not come after the current version ' + formatVersion(from));
    }
    return formatVersion(to);
  }

  const wasPrerelease = from.prerelease.length > 0;
  const to: Version = { ...from, prerelease: [] };
  switch (release as Bump) {
    case 'major':
      if (!(wasPrerelease && from.minor === 0 && from.patch === 0)) {
        to.major++;
      }
      to.minor = 0;
      to.patch = 0;
      break;
    case 'minor':
      if (!(wasPrerelease && from.patch === 0)) {
        to.minor++;
      }
      to.patch = 0;
      break;
    case 'patch':
      if (!wasPrerelease) {
        to.patch++;
      }
      break;
    case 'prerelease':
      if (wasPrerelease) {
        to.prerelease = [...from.prerelease];
        let last = to.prerelease.length - 1;
        while (last >= 0 && typeof to.prerelease[last] !== 'number') {
          last--;
        }
        if (last >= 0) {
          to.prerelease[last] = (to.prerelease[last] as number) + 1;
        } else {
          to.prerelease.push(0);
        }
      } else {
        to.patch++;
        to.prerelease = [0];
      }
      break;
  }
  return formatVersion(to);
}

/** the npm dist-tag a version is published under: `next` for a prerelease, so that `npm install` without a tag never gives one, and `latest` otherwise */
export function distTag(version: Version): 'latest' | 'next' {
  return version.prerelease.length ? 'next' : 'latest';
}

/** a release tag of the repository, with the name the package.json of its commit has */
export interface ReleaseTag {
  tag: string;
  /** undefined if the commit has no package.json that can be read */
  packageName: string | undefined;
}

/**
 * The tag of the release before the given version: the highest version below it among the tags
 * whose commit has a package.json with this name. The repository also holds the `v0.5.x` tags
 * of homebridge-fhem, the package this one started from. Those name another package, so they
 * are no releases of this one, whatever their number. undefined if there is none.
 */
export function previousRelease(tags: ReleaseTag[], name: string, version: string): string | undefined {
  const next = parseVersion(version);
  if (!next) {
    return undefined;
  }

  let best: { tag: string; version: Version } | undefined;
  for (const { tag, packageName } of tags) {
    const candidate = parseVersion(tag);
    if (!candidate || packageName !== name || compareVersions(candidate, next) >= 0) {
      continue;
    }
    if (!best || compareVersions(candidate, best.version) > 0) {
      best = { tag, version: candidate };
    }
  }
  return best?.tag;
}

/** the text of a package.json with its version replaced, everything else as it was */
export function withVersion(packageJson: string, version: string): string {
  const line = /^(\s*"version"\s*:\s*")[^"]*(")/m;
  const text = packageJson.replace(line, (_all, before: string, after: string) => before + version + after);
  if (!line.test(packageJson) || (JSON.parse(text) as { version?: unknown }).version !== version) {
    throw new Error('package.json has no "version" on a line of its own to replace');
  }
  return text;
}

// ---- release notes

export interface Commit {
  hash: string;
  subject: string;
  /** the message below the subject */
  body: string;
}

export interface ReleaseNotes {
  breaking: string[];
  features: string[];
  fixes: string[];
  other: string[];
  /** how many commits are left out because they change nothing for someone who uses the package */
  internal: number;
  /** the subjects that are listed as they are, as their commits say nothing for users */
  unexplained: string[];
}

/** the types of commits that change nothing for someone who uses the package. they are counted, not listed. */
const INTERNAL = new Set(['build', 'chore', 'ci', 'docs', 'refactor', 'style', 'test']);

/**
 * What the body of a commit says behind a marker like `BREAKING CHANGE:`, up to the next empty
 * line or marker. Each entry is one line. A list has an entry for each of its items.
 */
function paragraphsBehind(marker: RegExp, body: string): string[] {
  return body
    .split(marker)
    .slice(1)
    .flatMap((rest) => (rest.trimStart().split(/\n\s*\n|\n(?=(?:BREAKING[ -]CHANGE|RELEASE[ -]NOTE):)/)[0] ?? '').split(/^\s*[-*]\s+/m))
    .map((entry) => entry.replace(/\s+/g, ' ').trim())
    .filter((entry) => entry !== '');
}

const BREAKING_CHANGE = /^BREAKING[ -]CHANGE:/m;
const RELEASE_NOTE = /^RELEASE[ -]NOTE:/m;

/** a subject as a sentence begins. a word with a capital in it, like homebridgeMapping, is a name and stays. */
const capitalised = (text: string): string => text.replace(/^[a-z]+(?=\s)/, (word) => word.charAt(0).toUpperCase() + word.slice(1));

/**
 * Sorts the commits into the groups of the release notes, in the order given.
 *
 * Subjects are written for who works on the package. What users are to read stands in the body,
 * behind `RELEASE NOTE:`. A commit without one is listed with its subject, and one with
 * `RELEASE NOTE: none` is only counted.
 *
 * A commit is breaking with a `!` before the colon of its subject, or with a `BREAKING CHANGE:`
 * in its body, which says what users have to do. If it has a release note as well, that is
 * listed too. `feat` commits are features and `fix` commits fixes. Commits of the types that only
 * matter to who works on the package (tests, ci, build, chores, documentation, refactoring, style)
 * are counted, unless they are breaking or have a release note. Everything else is listed, also
 * commits that do not follow the convention. The commits of earlier releases,
 * `chore(release): ...`, are left out entirely.
 */
export function groupCommits(commits: Commit[]): ReleaseNotes {
  const notes: ReleaseNotes = { breaking: [], features: [], fixes: [], other: [], internal: 0, unexplained: [] };

  for (const commit of commits) {
    const subject = commit.subject.trim();
    const match = /^(\w+)(?:\(([^)]*)\))?(!)?:\s*(.+)$/.exec(subject);
    const type = match?.[1]?.toLowerCase();
    const scope = match?.[2];

    if (type === 'chore' && scope === 'release') {
      continue;
    }

    const actions = paragraphsBehind(BREAKING_CHANGE, commit.body);
    const written = paragraphsBehind(RELEASE_NOTE, commit.body);
    const silent = written.length === 1 && /^none\.?$/i.test(written[0] as string);
    const explained = silent ? [] : written;
    const breaking = match?.[3] === '!' || actions.length > 0;

    if (!breaking && !explained.length && (silent || (type !== undefined && INTERNAL.has(type)))) {
      notes.internal++;
      continue;
    }

    let entries = explained;
    if (!explained.length && !actions.length) {
      entries = [(scope ? scope + ': ' : '') + capitalised(match?.[4] ?? subject)];
      notes.unexplained.push(subject);
    }

    notes.breaking.push(...actions);
    if (breaking && !actions.length) {
      notes.breaking.push(...entries);
    } else if (type === 'feat') {
      notes.features.push(...entries);
    } else if (type === 'fix') {
      notes.fixes.push(...entries);
    } else {
      notes.other.push(...entries);
    }
  }

  return notes;
}

/**
 * The release notes as the message of the tag, which GitHub shows as markdown and `git show` as
 * it is, with the groups that have entries.
 *
 * @param details the address of a page with every commit of the release
 */
export function formatNotes(name: string, version: string, notes: ReleaseNotes, details?: string): string {
  const sections: [string, string[]][] = [
    ['Check before you update', notes.breaking],
    ['New', notes.features],
    ['Fixed', notes.fixes],
    ['Also changed', notes.other],
  ];

  let text = name + ' v' + version + '\n';
  for (const [title, entries] of sections) {
    if (entries.length) {
      text += '\n**' + title + '**\n\n' + entries.map((entry) => '- ' + entry + '\n').join('');
    }
  }
  if (!sections.some(([, entries]) => entries.length)) {
    text += notes.internal ? '\nNothing changes for you: only tests, build or documentation did.\n' : '\nNo changes.\n';
  }
  return details === undefined ? text : text + '\nEvery change in detail: ' + details + '\n';
}

/** the page of GitHub that compares two tags. undefined if the repository of the package is not on GitHub. */
export function comparison(repository: string | undefined, from: string, to: string): string | undefined {
  const path = /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(repository ?? '')?.[1];
  return path === undefined ? undefined : 'https://github.com/' + path + '/compare/' + from + '...' + to;
}

// ---- the command line

export interface Arguments {
  /** patch, minor, major, prerelease or a version */
  release: string;
  dryRun: boolean;
  /** the ref the notes start after, instead of the release before. undefined if not given. */
  notesFrom?: string;
}

export const USAGE = 'usage: bun run release <patch|minor|major|prerelease|x.y.z> [--notes-from <ref>] [--dry-run]';

/** what the command line asks for. throws an error for anything but one release and the options. */
export function parseArguments(argv: string[]): Arguments {
  const others: string[] = [];
  let dryRun = false;
  let notesFrom: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const argument = argv[i] as string;
    if (argument === '--dry-run') {
      dryRun = true;
    } else if (argument === '--notes-from' || argument.startsWith('--notes-from=')) {
      // the ref is the next argument, or follows the equals sign
      const ref = argument === '--notes-from' ? argv[++i] : argument.slice('--notes-from='.length);
      if (ref === undefined || ref === '' || ref.startsWith('-')) {
        throw new Error('--notes-from needs a ref: a commit, a tag or a branch');
      }
      notesFrom = ref;
    } else if (argument.startsWith('--')) {
      throw new Error('unknown option ' + argument);
    } else {
      others.push(argument);
    }
  }

  const [release, ...rest] = others;
  if (release === undefined || rest.length) {
    throw new Error('exactly one of patch, minor, major, prerelease or a version is needed');
  }
  return notesFrom === undefined ? { release, dryRun } : { release, dryRun, notesFrom };
}

// ---- what touches the repository

const root = join(import.meta.dirname, '..');
const MAIN = 'main';
const REMOTE = 'origin';
const WORKFLOW = '.github/workflows/release.yml';

/** the output of a git command, without the line break at its end */
function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
}

/** like git, undefined when the command fails */
function gitOrNothing(...args: string[]): string | undefined {
  try {
    return git(...args);
  } catch {
    return undefined;
  }
}

/** why the release can not be made from this checkout. empty if it can. reads only, also from origin. */
function obstacles(tag: string, isPrivate: boolean): string[] {
  const problems: string[] = [];

  if (isPrivate) {
    problems.push('package.json says "private": true, so npm would refuse to publish the release');
  }

  const branch = gitOrNothing('rev-parse', '--abbrev-ref', 'HEAD');
  if (branch !== MAIN) {
    problems.push('the branch is ' + (branch ?? 'unknown') + ', a release is made from ' + MAIN);
  }

  const changes = git('status', '--porcelain');
  if (changes !== '') {
    problems.push('the working tree is not clean:\n' + changes);
  }

  const local = gitOrNothing('rev-parse', '--verify', '--quiet', 'refs/heads/' + MAIN);
  const listed = gitOrNothing('ls-remote', REMOTE, 'refs/heads/' + MAIN, 'refs/tags/' + tag);
  if (local === undefined) {
    problems.push('there is no local branch ' + MAIN);
  }
  if (listed === undefined) {
    problems.push(REMOTE + ' can not be asked for its ' + MAIN + ' branch and its tags');
  } else {
    // each line is the commit, a tab and the name
    const refs = new Map(
      listed.split('\n').map((line): [string, string] => {
        const [commit = '', name = ''] = line.split('\t');
        return [name, commit];
      }),
    );
    const remote = refs.get('refs/heads/' + MAIN);
    if (local !== undefined && remote !== local) {
      problems.push('local ' + MAIN + ' (' + local.slice(0, 7) + ') is not ' + REMOTE + '/' + MAIN + ' (' + (remote?.slice(0, 7) ?? 'missing') + ')');
    }
    if (refs.has('refs/tags/' + tag)) {
      problems.push('the tag ' + tag + ' exists on ' + REMOTE);
    }
  }

  if (gitOrNothing('rev-parse', '--verify', '--quiet', 'refs/tags/' + tag) !== undefined) {
    problems.push('the tag ' + tag + ' exists');
  }

  return problems;
}

/** the release tags that lead to this commit, each with the name of the package at its commit */
function releaseTags(): ReleaseTag[] {
  return git('tag', '--list', 'v[0-9]*', '--merged', 'HEAD')
    .split('\n')
    .filter((tag) => tag !== '')
    .map((tag) => {
      let packageName: string | undefined;
      try {
        const name = (JSON.parse(git('show', tag + ':package.json')) as { name?: unknown }).name;
        packageName = typeof name === 'string' ? name : undefined;
      } catch {
        // a commit without a package.json that can be read is no release of this package
      }
      return { tag, packageName };
    });
}

/** the package this one started from. its history is in the repository as well. */
const UPSTREAM_PACKAGE = 'homebridge-fhem';

/**
 * Where the history of this package starts: the last commit that changed package.json away from
 * the name of homebridge-fhem. The package may have been renamed since, so its own name can not
 * be looked for. undefined if it can not be told.
 */
function firstCommitOfPackage(): string | undefined {
  const found = gitOrNothing('log', '--format=%H', '-S"name": ' + JSON.stringify(UPSTREAM_PACKAGE), 'HEAD', '--', 'package.json');
  const commit = found?.split('\n')[0] || undefined;
  if (commit === undefined) {
    return undefined;
  }
  try {
    const name = (JSON.parse(git('show', commit + ':package.json')) as { name?: unknown }).name;
    return name === UPSTREAM_PACKAGE ? undefined : commit;
  } catch {
    return undefined;
  }
}

/** where the notes of a release start */
interface NotesStart {
  /** the commits in the notes, as a range for git log */
  range: string;
  /** the same for a reader */
  described: string;
  /** the tag of the release before, if they start there */
  previous?: string;
}

/**
 * The commits the notes of this release are made from: those after the ref that was asked for,
 * else those after the release before, else, for the first release of the package, everything
 * from the commit on that took package.json away from homebridge-fhem. Throws if the ref that was
 * asked for is none.
 */
function notesStart(name: string, version: string, notesFrom: string | undefined): NotesStart {
  if (notesFrom !== undefined) {
    const commit = gitOrNothing('rev-parse', '--verify', '--quiet', notesFrom + '^{commit}');
    if (commit === undefined) {
      throw new Error('--notes-from: ' + JSON.stringify(notesFrom) + ' is no commit, tag or branch of this repository');
    }
    return { range: commit + '..HEAD', described: 'the commits after ' + notesFrom + ' (' + commit.slice(0, 7) + ')' };
  }

  const previous = previousRelease(releaseTags(), name, version);
  if (previous !== undefined) {
    return { range: previous + '..HEAD', described: 'the commits since ' + previous, previous };
  }

  const first = firstCommitOfPackage();
  const parent = first === undefined ? undefined : gitOrNothing('rev-parse', '--verify', '--quiet', first + '^');
  if (first === undefined || parent === undefined) {
    return { range: 'HEAD', described: 'all commits, as there is no release of ' + name + ' before this one' };
  }
  return {
    range: parent + '..HEAD',
    described: 'the first commit of ' + name + ' (' + first.slice(0, 7) + ') and all after it, as there is no release of ' + name + ' before this one',
  };
}

/** the commits of the range, oldest first, without merges */
function commitsIn(range: string): Commit[] {
  // git writes the separators for %x1f and %x1e: no subject or body holds them
  const fields = '\u001f';
  const records = '\u001e';
  const log = git('log', '--no-merges', '--reverse', '--format=%H%x1f%s%x1f%b%x1e', range);
  return log
    .split(records)
    .map((record) => record.trim())
    .filter((record) => record !== '')
    .map((record) => {
      const [hash = '', subject = '', body = ''] = record.split(fields);
      return { hash, subject, body };
    });
}

function main(argv: string[]): number {
  let wanted: Arguments;
  try {
    wanted = parseArguments(argv);
  } catch (error) {
    console.error((error as Error).message + '\n' + USAGE);
    return 2;
  }

  const packagePath = join(root, 'package.json');
  const packageJson = readFileSync(packagePath, 'utf8');
  const pkg = JSON.parse(packageJson) as { name: string; version: string; private?: boolean; repository?: { url?: string } };

  let version: string;
  try {
    version = nextVersion(pkg.version, wanted.release);
  } catch (error) {
    console.error((error as Error).message + '\n' + USAGE);
    return 2;
  }
  const tag = 'v' + version;
  const message = 'chore(release): ' + tag;

  let start: NotesStart;
  try {
    start = notesStart(pkg.name, version, wanted.notesFrom);
  } catch (error) {
    console.error((error as Error).message + '\n' + USAGE);
    return 2;
  }

  const problems = obstacles(tag, pkg.private === true);
  const grouped = groupCommits(commitsIn(start.range));
  const details = start.previous === undefined ? undefined : comparison(pkg.repository?.url, start.previous, tag);
  const notes = formatNotes(pkg.name, version, grouped, details);
  const unexplained = grouped.unexplained.length
    ? 'These have no RELEASE NOTE: in their commit, so users read the subject:\n' + grouped.unexplained.map((subject) => '  - ' + subject).join('\n') + '\n'
    : '';
  const npmTag = distTag(parseVersion(version) as Version);
  const pushCommands = ['git push ' + REMOTE + ' ' + MAIN, 'git push ' + REMOTE + ' ' + tag];
  const aboutPublishing =
    'Pushing the tag starts ' +
    WORKFLOW +
    ', which checks the tag, publishes ' +
    pkg.name +
    '@' +
    version +
    ' to npm under the dist-tag ' +
    npmTag +
    ' and creates the GitHub release with the notes of the tag. Nothing is published before that push.';

  if (wanted.dryRun) {
    console.log('dry run: nothing is changed.\n');
    console.log('version: ' + pkg.version + ' -> ' + version);
    console.log('npm dist-tag: ' + npmTag + (npmTag === 'next' ? ' (a prerelease)' : ''));
    console.log('notes from: ' + start.described + '\n');
    console.log('would');
    console.log('  1. run: bun run verify');
    console.log('  2. set "version" in package.json to ' + version);
    console.log('  3. commit package.json as: ' + message);
    console.log('  4. create the annotated tag ' + tag + ' with these notes as its message:\n');
    console.log(notes);
    if (unexplained) {
      console.log(unexplained);
    }
    console.log('and would then leave it to you to run:');
    console.log(pushCommands.map((command) => '  ' + command).join('\n'));
    console.log('\n' + aboutPublishing);
    if (problems.length) {
      console.error('\nthe release would be refused here:\n' + problems.map((problem) => '  - ' + problem).join('\n'));
      return 1;
    }
    return 0;
  }

  if (problems.length) {
    console.error('no release is made:\n' + problems.map((problem) => '  - ' + problem).join('\n'));
    return 1;
  }

  console.log('releasing ' + pkg.name + ' ' + pkg.version + ' -> ' + version + ', for the npm dist-tag ' + npmTag + '\n');
  try {
    execFileSync('bun', ['run', 'verify'], { cwd: root, stdio: 'inherit' });
  } catch {
    console.error('\nno release is made: bun run verify failed.');
    return 1;
  }
  const left = git('status', '--porcelain');
  if (left !== '') {
    console.error('\nno release is made: bun run verify changed the working tree:\n' + left);
    return 1;
  }

  writeFileSync(packagePath, withVersion(packageJson, version));
  try {
    git('add', 'package.json');
    git('commit', '--message', message);
  } catch (error) {
    writeFileSync(packagePath, packageJson);
    gitOrNothing('reset', '--quiet', 'HEAD', '--', 'package.json');
    console.error('\nno release is made: the commit failed, package.json is as it was.\n' + String(error));
    return 1;
  }
  try {
    execFileSync('git', ['tag', '--annotate', tag, '--cleanup=verbatim', '--file', '-'], { cwd: root, input: notes, stdio: ['pipe', 'inherit', 'inherit'] });
  } catch (error) {
    console.error('\nthe commit "' + message + '" was made, but the tag failed. undo the commit with: git reset --hard HEAD~1\n' + String(error));
    return 1;
  }

  console.log('\n' + notes);
  if (unexplained) {
    console.log(unexplained);
  }
  console.log('committed "' + message + '" and tagged it ' + tag + '. Nothing was pushed or published.\n');
  console.log('To push the commit and the tag:');
  console.log(pushCommands.map((command) => '  ' + command).join('\n'));
  console.log('\n' + aboutPublishing);
  return 0;
}

// only when run as a script, not when the tests import the functions above
if (process.argv[1] !== undefined && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  process.exitCode = main(process.argv.slice(2));
}
