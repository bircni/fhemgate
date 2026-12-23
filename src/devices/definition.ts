// what tells that a device fhem lists again is still the one its accessory was built from
import type { Jsonlist2Device } from './types.ts';

/** the internals the plugin looks at. the others, like the time of the last message, say nothing about what a device is. */
export const DEFINING_INTERNALS = [
  'NAME',
  'TYPE',
  'FUUID',
  'DEF',
  'MAC',
  'SUBTYPE',
  'UDN',
  'addr',
  'ccurole',
  'ccurolectrl',
  'ccurolestate',
  'ccutype',
  'id',
  'inputs',
  'model',
  'modelid',
  'type',
  'uniqueid',
];

/** the readings that say what a device is, and not how it is doing */
const DEFINING_READINGS = new Set(['model', 'D-serialNr']);

/** fhem has the reading, but not heard a value of the device yet */
const isEmpty = (value: string | undefined): boolean => value === undefined || value.trim() === '' || value === '???';

/**
 * What the accessory of a device is built from, as text: as long as it stays the same, building
 * the accessory again would give the same one. That is the attributes, the set commands, the
 * internals the plugin looks at, and which readings there are. Some rules look at the value of a
 * reading, to tell a number from no number or one unit from another. That is settled with the
 * first value, so whether there is one is all that counts here.
 *
 * To be asked before the accessory is built, which may change what it is given.
 */
export function definitionOf(s: Jsonlist2Device): string {
  // fhem does report devices without readings or attributes
  const readings = Object.entries((s.Readings as Jsonlist2Device['Readings'] | undefined) ?? {}).map(([name, reading]) =>
    DEFINING_READINGS.has(name) ? [name, reading?.Value] : [name, isEmpty(reading?.Value)],
  );
  const attributes = Object.entries((s.Attributes as Jsonlist2Device['Attributes'] | undefined) ?? {});
  const byName = (a: unknown[], b: unknown[]): number => (String(a[0]) < String(b[0]) ? -1 : 1);

  return JSON.stringify([DEFINING_INTERNALS.map((name) => s.Internals[name] ?? null), s.PossibleSets, attributes.sort(byName), readings.sort(byName)]);
}
