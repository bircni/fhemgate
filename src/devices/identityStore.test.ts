import type { Logging } from 'homebridge';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLog, type CapturedLog } from '../../test/support/log.ts';
import { IDENTITIES_FILE, IdentityStore } from './identityStore.ts';

let storage: string;
let captured: CapturedLog;
let log: Logging;

const stored = () => JSON.parse(readFileSync(join(storage, IDENTITIES_FILE), 'utf8')) as unknown;

beforeEach(() => {
  storage = mkdtempSync(join(tmpdir(), 'fhemgate-identity-store-'));
  captured = createLog();
  log = captured as unknown as Logging;
});

afterEach(() => {
  rmSync(storage, { recursive: true, force: true });
});

describe('the identities of child bridges, which share the file', () => {
  it('keeps what another child bridge wrote to the file since it was read', () => {
    writeFileSync(join(storage, IDENTITIES_FILE), JSON.stringify({ version: 1, identities: { old: 'old-id' } }));
    const first = new IdentityStore(storage);
    const second = new IdentityStore(storage);
    first.resolve('a', 'a-id', log);
    second.resolve('b', 'b-id', log);

    first.save(log);
    second.save(log);

    expect(stored()).toEqual({ version: 1, identities: { old: 'old-id', a: 'a-id', b: 'b-id' } });
    expect(readdirSync(storage)).toEqual([IDENTITIES_FILE]);
    expect(captured.lines).toEqual([]);
  });

  it('are written through a temporary file of their own, not one another process may be writing', () => {
    // what a process that writes through the same name at this moment has made of it
    mkdirSync(join(storage, IDENTITIES_FILE + '.tmp'));
    const identities = new IdentityStore(storage);
    identities.resolve('a', 'a-id', log);

    identities.save(log);

    expect(stored()).toEqual({ version: 1, identities: { a: 'a-id' } });
    expect(captured.lines).toEqual([]);
  });
});

describe('a file with the identities that can not be read', () => {
  it('is left as it is, also when it became damaged after it was read', () => {
    const identities = new IdentityStore(storage);
    identities.resolve('a', 'a-id', log);
    writeFileSync(join(storage, IDENTITIES_FILE), '{"version":1,');

    identities.save(log);

    expect(readFileSync(join(storage, IDENTITIES_FILE), 'utf8')).toBe('{"version":1,');
    expect(captured.lines.filter((line) => line.startsWith('warn ') && line.includes('can not be read'))).toHaveLength(1);
  });

  it('is left as it is when reading it fails for another reason than that it is missing', () => {
    // a directory where the file should be can not be read, also not by root, as a file without permission can
    const file = join(storage, IDENTITIES_FILE);
    mkdirSync(file);
    const identities = new IdentityStore(storage);

    expect(identities.resolve('a', 'a-id', log)).toBe('a-id');
    identities.save(log);

    expect(readdirSync(file)).toEqual([]);
    expect(captured.lines).toHaveLength(1);
    expect(captured.lines[0]).toContain('can not be read and is left as it is');
  });
});
