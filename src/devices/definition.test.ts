import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFINING_INTERNALS, definitionOf } from './definition.ts';
import type { Jsonlist2Device } from './types.ts';

const lamp = (): Jsonlist2Device => ({
  Name: 'lamp',
  PossibleSets: 'on off pct:slider,0,1,100',
  PossibleAttrs: 'alias room',
  Internals: { NAME: 'lamp', TYPE: 'HUEDevice', FUUID: 'f-1', STATE: 'on', MSGCNT: '17' },
  Readings: {
    state: { Value: 'on', Time: '2026-12-22 10:00:00' },
    pct: { Value: '40', Time: '2026-12-22 10:00:00' },
    battery: { Value: '???', Time: '2026-12-22 10:00:00' },
  },
  Attributes: { room: 'HomeKit', alias: 'Lamp' },
});

/** the definition of the lamp after something about it changed */
const after = (change: (s: Jsonlist2Device) => void): string => {
  const s = lamp();
  change(s);
  return definitionOf(s);
};

describe('the definition of a device', () => {
  const before = definitionOf(lamp());

  it('stays the same while the device only does what it does', () => {
    expect(
      after((s) => {
        s.Internals.STATE = 'off';
        s.Internals.MSGCNT = '18';
        s.Readings.state = { Value: 'off', Time: '2026-12-22 11:00:00' };
        s.Readings.pct = { Value: '0', Time: '2026-12-22 11:00:00' };
      }),
    ).toBe(before);
  });

  it('does not depend on the order fhem lists things in', () => {
    expect(
      after((s) => {
        const { state, pct, battery } = s.Readings;
        s.Readings = { battery, pct, state };
        s.Attributes = { alias: s.Attributes.alias, room: s.Attributes.room };
      }),
    ).toBe(before);
  });

  it.each<[string, (s: Jsonlist2Device) => void]>([
    ['an attribute that is new', (s) => (s.Attributes.genericDeviceType = 'light')],
    ['an attribute with another value', (s) => (s.Attributes.alias = 'Desk lamp')],
    ['an attribute that was deleted', (s) => delete s.Attributes.alias],
    ['other set commands', (s) => (s.PossibleSets = 'on off')],
    ['another name', (s) => (s.Internals.NAME = 'desk_lamp')],
    ['another definition in fhem', (s) => (s.Internals.DEF = '3 IODev=bridge')],
    ['a reading that is new', (s) => (s.Readings.hue = { Value: '1', Time: '2026-12-22 10:00:00' })],
    ['a reading that is gone', (s) => delete s.Readings.pct],
    ['the first value of a reading', (s) => (s.Readings.battery = { Value: 'ok', Time: '2026-12-22 10:00:00' })],
    ['the model, which some devices tell in a reading', (s) => (s.Readings.model = { Value: 'LCT001', Time: '2026-12-22 10:00:00' })],
  ])('changes with %s', (_what, change) => {
    expect(after(change)).not.toBe(before);
  });

  it('tells one model in a reading from another', () => {
    const model = (value: string) => after((s) => (s.Readings.model = { Value: value, Time: '2026-12-22 10:00:00' }));

    expect(model('LCT001')).not.toBe(model('LWB004'));
  });

  it('is there for a device fhem lists without readings and attributes', () => {
    const bare = after((s) => {
      delete (s as Partial<Jsonlist2Device>).Readings;
      delete (s as Partial<Jsonlist2Device>).Attributes;
    });

    expect(bare).not.toBe(before);
  });

  // an internal a rule looks at that is not in the list would leave a changed device as it was
  it('takes in every internal the plugin looks at', () => {
    const src = join(import.meta.dirname, '..');
    const read = new Set<string>();
    for (const file of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
      if (file.endsWith('.ts') && !file.endsWith('.test.ts')) {
        for (const [, name] of readFileSync(join(src, file), 'utf8').matchAll(/Internals\??\.([A-Za-z_]+)/g)) {
          read.add(name as string);
        }
      }
    }

    expect(read.size).toBeGreaterThan(5);
    expect([...read].filter((name) => !DEFINING_INTERNALS.includes(name))).toEqual([]);
  });
});
