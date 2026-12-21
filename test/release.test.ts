// the parts of scripts/release.ts that decide something without touching the repository
import { describe, expect, it } from 'vitest';
import { releaseOfTag, supportsTrustedPublishing, TRUSTED_PUBLISHING_NPM } from '../scripts/release-tag.ts';
import {
  comparison,
  compareVersions,
  distTag,
  formatNotes,
  formatVersion,
  groupCommits,
  nextVersion,
  parseArguments,
  parseVersion,
  previousRelease,
  withVersion,
  type Commit,
  type ReleaseTag,
} from '../scripts/release.ts';

const commit = (subject: string, body = '', hash = 'abcdef0123456789'): Commit => ({ hash, subject, body });

describe('a version', () => {
  it('is read with its prerelease, with or without a v in front', () => {
    expect(parseVersion('1.2.3')).toEqual({ major: 1, minor: 2, patch: 3, prerelease: [] });
    expect(parseVersion('v0.6.0-alpha.0')).toEqual({ major: 0, minor: 6, patch: 0, prerelease: ['alpha', 0] });
    expect(formatVersion({ major: 0, minor: 6, patch: 0, prerelease: ['alpha', 0] })).toBe('0.6.0-alpha.0');
  });

  it.each(['', '1.2', '1.2.3.4', '01.2.3', '1.2.3-', '1.2.3+build', 'patch', 'latest'])('is not %j', (text) => {
    expect(parseVersion(text)).toBeUndefined();
  });

  it('comes after its prereleases, and prereleases are ordered part by part', () => {
    const sorted = [
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0-beta',
      '1.0.0-beta.2',
      '1.0.0-beta.11',
      '1.0.0-rc.1',
      '1.0.0',
      '1.0.1',
      '1.1.0',
      '2.0.0',
    ];
    const shuffled = sorted.map((_, index) => sorted[sorted.length - 1 - index] as string);
    shuffled.sort((a, b) => compareVersions(parseVersion(a) as never, parseVersion(b) as never));
    expect(shuffled).toEqual(sorted);
    expect(compareVersions(parseVersion('1.2.3-rc.1') as never, parseVersion('1.2.3-rc.1') as never)).toBe(0);
  });
});

describe('the next version', () => {
  it.each([
    ['1.2.3', 'patch', '1.2.4'],
    ['1.2.3', 'minor', '1.3.0'],
    ['1.2.3', 'major', '2.0.0'],
    ['1.2.3', 'prerelease', '1.2.4-0'],
    // a prerelease of the release that is asked for becomes that release
    ['0.6.0-alpha.0', 'patch', '0.6.0'],
    ['0.6.0-alpha.0', 'minor', '0.6.0'],
    ['0.6.0-alpha.0', 'major', '1.0.0'],
    ['1.0.0-rc.1', 'major', '1.0.0'],
    ['0.6.1-alpha.0', 'minor', '0.7.0'],
    ['0.6.0-alpha.0', 'prerelease', '0.6.0-alpha.1'],
    ['0.6.0-alpha', 'prerelease', '0.6.0-alpha.0'],
    ['0.6.0-1.beta', 'prerelease', '0.6.0-2.beta'],
    ['0.6.0-alpha.0', '0.6.0-beta.0', '0.6.0-beta.0'],
    ['0.6.0-alpha.0', 'v0.6.0', '0.6.0'],
  ])('after %s is, for %s, %s', (current, release, expected) => {
    expect(nextVersion(current, release)).toBe(expected);
  });

  it('has to come after the current one', () => {
    expect(() => nextVersion('0.6.0-alpha.0', '0.5.9')).toThrow('does not come after');
    expect(() => nextVersion('0.6.0', '0.6.0')).toThrow('does not come after');
    expect(() => nextVersion('0.6.0', '0.6.0-rc.1')).toThrow('does not come after');
  });

  it('is refused for a request or a current version that is none', () => {
    expect(() => nextVersion('0.6.0', 'bugfix')).toThrow('"bugfix" is neither patch, minor, major, prerelease nor a version');
    expect(() => nextVersion('next', 'patch')).toThrow('the current version "next" is no version');
  });

  it('starts from 0.0.0 with the first release asked for by its number', () => {
    expect(nextVersion('0.0.0', '0.1.0')).toBe('0.1.0');
    expect(nextVersion('0.0.0', 'minor')).toBe('0.1.0');
  });

  it('replaces the version in package.json and nothing else', () => {
    const before = '{\n  "name": "x",\n  "version": "0.6.0-alpha.0",\n  "dependencies": { "y": "0.6.0-alpha.0" }\n}\n';
    expect(withVersion(before, '0.6.0')).toBe('{\n  "name": "x",\n  "version": "0.6.0",\n  "dependencies": { "y": "0.6.0-alpha.0" }\n}\n');
    expect(() => withVersion('{ "name": "x" }', '0.6.0')).toThrow('no "version"');
  });
});

describe('the npm dist-tag', () => {
  it('is next for a prerelease, so that an install without a tag never gets one, and latest otherwise', () => {
    expect(distTag(parseVersion('0.1.0') as never)).toBe('latest');
    expect(distTag(parseVersion('1.0.0-rc.1') as never)).toBe('next');
    expect(distTag(parseVersion('0.6.0-alpha.0') as never)).toBe('next');
  });
});

describe('the release before', () => {
  const ours = (tag: string): ReleaseTag => ({ tag, packageName: 'homebridge-fhemgate' });
  // the tags homebridge-fhem left in the repository
  const upstream = (tag: string): ReleaseTag => ({ tag, packageName: 'homebridge-fhem' });

  it('is none for the first release, also with the higher tags of homebridge-fhem in the repository', () => {
    expect(previousRelease([upstream('v0.5.54'), upstream('v0.5.27')], 'homebridge-fhemgate', '0.1.0')).toBeUndefined();
    expect(previousRelease([upstream('v0.5.54')], 'homebridge-fhemgate', '0.6.0')).toBeUndefined();
    expect(previousRelease([], 'homebridge-fhemgate', '0.1.0')).toBeUndefined();
  });

  it('is the highest release of this package below the new version', () => {
    const tags = [upstream('v0.5.54'), ours('v0.1.0'), ours('v0.2.0-rc.1'), ours('v0.1.1'), ours('v0.3.0')];
    expect(previousRelease(tags, 'homebridge-fhemgate', '0.2.0')).toBe('v0.2.0-rc.1');
    expect(previousRelease(tags, 'homebridge-fhemgate', '0.2.0-rc.2')).toBe('v0.2.0-rc.1');
    expect(previousRelease(tags, 'homebridge-fhemgate', '0.2.0-rc.1')).toBe('v0.1.1');
    expect(previousRelease(tags, 'homebridge-fhemgate', '1.0.0')).toBe('v0.3.0');
  });

  it('ignores tags that are no versions, and commits without a package.json', () => {
    const tags = [ours('v-next'), { tag: 'v0.4.0', packageName: undefined }, ours('v0.1.0')];
    expect(previousRelease(tags, 'homebridge-fhemgate', '0.5.0')).toBe('v0.1.0');
    expect(previousRelease(tags, 'homebridge-fhemgate', 'latest')).toBeUndefined();
  });
});

describe('the release notes', () => {
  const nothing = { breaking: [], features: [], fixes: [], other: [], internal: 0, unexplained: [] };

  it('say what the release note of a commit says, in the group of its type', () => {
    const notes = groupCommits([
      commit('feat: map the first channel', 'why it is done this way\n\nRELEASE NOTE: Shelly relays work\nwithout a mapping.\n\nRefs: 12'),
      commit('fix(hmccu): read ccurolectrl', 'RELEASE-NOTE: Blinds behind a CCU open again.'),
      commit('perf: cache', 'RELEASE NOTE: Starts faster.'),
      commit('build: bundle the history', 'RELEASE NOTE: The history needs no other plugin.'),
    ]);

    expect(notes).toEqual({
      ...nothing,
      features: ['Shelly relays work without a mapping.'],
      fixes: ['Blinds behind a CCU open again.'],
      other: ['Starts faster.', 'The history needs no other plugin.'],
    });
  });

  it('have an entry for each item of a list, and for each release note, also with the line ends of a pull request', () => {
    const body =
      'RELEASE NOTE:\n- Remotes have\n  their buttons.\n* Nuki is a lock.\n\n- no part of it\n\nRELEASE NOTE: MAX has modes.\nBREAKING CHANGE: Blinds turn round.';
    const expected = { ...nothing, breaking: ['Blinds turn round.'], features: ['Remotes have their buttons.', 'Nuki is a lock.', 'MAX has modes.'] };

    expect(groupCommits([commit('feat: devices', body)])).toEqual(expected);
    expect(groupCommits([commit('feat: devices', body.replaceAll('\n', '\r\n'))])).toEqual(expected);
  });

  it('fall back to the subject, and name the commits they did so for', () => {
    const notes = groupCommits([
      commit('feat: support HomeMatic IP devices via HMCCU'),
      commit('fix(parser): read a mapping on several lines'),
      commit('fix: homebridgeMapping entries keep their case'),
      commit('Merge the old way of doing it'),
    ]);

    expect(notes).toEqual({
      ...nothing,
      features: ['Support HomeMatic IP devices via HMCCU'],
      fixes: ['parser: Read a mapping on several lines', 'homebridgeMapping entries keep their case'],
      other: ['Merge the old way of doing it'],
      unexplained: [
        'feat: support HomeMatic IP devices via HMCCU',
        'fix(parser): read a mapping on several lines',
        'fix: homebridgeMapping entries keep their case',
        'Merge the old way of doing it',
      ],
    });
  });

  it('put what users have to do first, for a ! in the subject or a BREAKING CHANGE in the body', () => {
    const notes = groupCommits([
      commit('feat!: drop node 20'),
      commit('build!: drop node 21', 'RELEASE NOTE: Node 21 no longer works.'),
      commit('refactor: read the configuration in one place', 'some text\n\nBREAKING CHANGE: Set ssl to\n  a boolean.\n\nRefs: 12'),
      commit('fix!: a fix', 'BREAKING-CHANGE: with a dash\n\nRELEASE NOTE: What it is good for.'),
    ]);

    expect(notes).toEqual({
      ...nothing,
      breaking: ['Drop node 20', 'Node 21 no longer works.', 'Set ssl to a boolean.', 'with a dash'],
      fixes: ['What it is good for.'],
      unexplained: ['feat!: drop node 20'],
    });
  });

  it('count the commits that change nothing for users instead of listing them', () => {
    const notes = groupCommits([
      commit('build: prepare the package for publishing'),
      commit('ci: publish a tagged release'),
      commit('chore: update the lockfile'),
      commit('docs(readme): install from npm'),
      commit('refactor: one place for the options'),
      commit('style: format'),
      commit('test(e2e): cover the migration'),
      commit('fix: a mistake of the commit before', 'RELEASE NOTE: none'),
    ]);

    expect(notes).toEqual({ ...nothing, internal: 8 });
  });

  it('leave out the commits of earlier releases', () => {
    expect(groupCommits([commit('chore(release): v0.5.0')])).toEqual(nothing);
  });

  it('have a section for every group that has entries, and end with where the details are', () => {
    const notes = formatNotes(
      'homebridge-fhemgate',
      '0.6.0',
      { ...nothing, breaking: ['b'], features: ['f1', 'f2'], other: ['o'], internal: 2 },
      'https://x.test',
    );

    expect(notes).toBe(
      'homebridge-fhemgate v0.6.0\n\n**Check before you update**\n\n- b\n\n**New**\n\n- f1\n- f2\n\n**Also changed**\n\n- o\n\nEvery change in detail: https://x.test\n',
    );
  });

  it('say so when nothing changed, or nothing for users', () => {
    expect(formatNotes('x', '1.0.0', nothing)).toBe('x v1.0.0\n\nNo changes.\n');
    expect(formatNotes('x', '1.0.0', { ...nothing, internal: 2 })).toBe('x v1.0.0\n\nNothing changes for you: only tests, build or documentation did.\n');
  });

  it('link the comparison of the two releases on GitHub', () => {
    const page = 'https://github.com/bircni/fhemgate/compare/v0.4.1...v0.5.0';

    for (const url of ['git+https://github.com/bircni/fhemgate.git', 'https://github.com/bircni/fhemgate', 'git@github.com:bircni/fhemgate.git']) {
      expect(comparison(url, 'v0.4.1', 'v0.5.0'), url).toBe(page);
    }
    expect(comparison('https://example.org/fhemgate.git', 'v0.4.1', 'v0.5.0')).toBeUndefined();
    expect(comparison(undefined, 'v0.4.1', 'v0.5.0')).toBeUndefined();
  });
});

describe('the command line', () => {
  it('names the release and whether it is a dry run, in any order', () => {
    expect(parseArguments(['patch'])).toEqual({ release: 'patch', dryRun: false });
    expect(parseArguments(['--dry-run', '1.0.0'])).toEqual({ release: '1.0.0', dryRun: true });
    expect(parseArguments(['minor', '--dry-run'])).toEqual({ release: 'minor', dryRun: true });
  });

  it('is refused without a release, with two, or with an option that is not known', () => {
    expect(() => parseArguments([])).toThrow('exactly one of');
    expect(() => parseArguments(['--dry-run'])).toThrow('exactly one of');
    expect(() => parseArguments(['patch', 'minor'])).toThrow('exactly one of');
    expect(() => parseArguments(['patch', '--push'])).toThrow('unknown option --push');
  });

  it('takes the ref the notes start after, as the next argument or after an equals sign', () => {
    expect(parseArguments(['0.1.0', '--notes-from', 'bcfc357^', '--dry-run'])).toEqual({ release: '0.1.0', dryRun: true, notesFrom: 'bcfc357^' });
    expect(parseArguments(['--notes-from=v0.1.0', 'patch'])).toEqual({ release: 'patch', dryRun: false, notesFrom: 'v0.1.0' });
  });

  it('is refused for --notes-from without a ref', () => {
    expect(() => parseArguments(['patch', '--notes-from'])).toThrow('--notes-from needs a ref');
    expect(() => parseArguments(['patch', '--notes-from='])).toThrow('--notes-from needs a ref');
    expect(() => parseArguments(['patch', '--notes-from', '--dry-run'])).toThrow('--notes-from needs a ref');
  });
});

describe('a pushed tag', () => {
  const pkg = { name: 'homebridge-fhemgate', version: '0.1.0' };

  it('publishes a release under latest and a prerelease under next', () => {
    expect(releaseOfTag('v0.1.0', pkg)).toEqual({ distTag: 'latest', prerelease: false });
    expect(releaseOfTag('v1.0.0-rc.1', { ...pkg, version: '1.0.0-rc.1' })).toEqual({ distTag: 'next', prerelease: true });
  });

  it('is refused unless it is v and the version of package.json', () => {
    expect(() => releaseOfTag('v0.1.1', pkg)).toThrow('the tag v0.1.1 is not v0.1.0');
    expect(() => releaseOfTag('0.1.0', pkg)).toThrow('is not v0.1.0');
    expect(() => releaseOfTag('v0.5.54', pkg)).toThrow('is not v0.1.0');
    expect(() => releaseOfTag('vnext', { ...pkg, version: 'next' })).toThrow('no version');
  });

  it('is refused for a private package', () => {
    expect(() => releaseOfTag('v0.1.0', { ...pkg, private: true })).toThrow('"private": true');
  });

  it('is published only by an npm that can use trusted publishing', () => {
    expect(supportsTrustedPublishing(TRUSTED_PUBLISHING_NPM)).toBe(true);
    expect(supportsTrustedPublishing('11.20.0')).toBe(true);
    expect(supportsTrustedPublishing('12.0.0')).toBe(true);
    expect(supportsTrustedPublishing('11.5.0')).toBe(false);
    expect(supportsTrustedPublishing('10.9.2')).toBe(false);
    expect(supportsTrustedPublishing('npm')).toBe(false);
  });
});
