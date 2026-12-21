// what the rules ask about a device
import type { Jsonlist2Device } from './types.ts';

/** whether the device has the set command, with or without a widget (`stop`, `stop:noArg`) */
export function hasSet(s: Jsonlist2Device, command: string): boolean {
  return s.PossibleSets.split(/\s+/).some((entry) => entry.split(':')[0] === command);
}

/** the values the widget of a set command lists, `heat` and `off` of `mode:heat,off`. none for a command without a widget. */
export function setValues(s: Jsonlist2Device, command: string): string[] {
  const entry = s.PossibleSets.split(/\s+/).find((candidate) => candidate.startsWith(command + ':'));
  return entry === undefined ? [] : entry.slice(command.length + 1).split(',');
}

/**
 * The commands of the setList attribute, without their FHEMWEB widgets (`auf:noArg`). They are
 * separated by any white space. For a MQTT2_DEVICE each line is one command, followed by the topic
 * and the message it sends.
 */
export function setListCommands(s: Jsonlist2Device): string[] {
  const setList = s.Attributes.setList ?? '';
  const entries = s.Internals.TYPE === 'MQTT2_DEVICE' ? setList.split('\n').map((line) => line.trim().split(/\s+/)[0] as string) : setList.split(/\s+/);
  return entries.map((entry) => entry.split(':')[0] as string).filter((command) => command !== '');
}

/**
 * Whether the homebridgeMapping attribute has an entry for the characteristic. An entry changes
 * the mapping the detection made. One that was written while there was none is complete on its own,
 * and a rule for devices that had no such mapping before leaves it alone.
 */
export function isMappedByUser(s: Jsonlist2Device, characteristic: string): boolean {
  return new RegExp(`(^|[\\s#"])${characteristic}["=:]`).test(s.Attributes.homebridgeMapping ?? '');
}
