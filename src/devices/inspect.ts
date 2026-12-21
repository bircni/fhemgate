// what the rules ask about a device
import type { Jsonlist2Device } from './types.ts';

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
