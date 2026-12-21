// Shelly devices. the module has a reading for the output of each channel: `relay` or `light` for
// a device with one, `relay_0`, `relay_1` and so on for one with more. the state only repeats it for
// a device with one channel, and says `OK` for the others and `Error: ...` when it is not reached.
import { CustomUUIDs } from '../../accessory/customCharacteristics.ts';
import type { Mapping } from '../../mapping/types.ts';
import type { Rule } from '../detect.ts';
import { hasSet } from '../inspect.ts';
import type { Jsonlist2Device } from '../types.ts';
import { switchedServices } from './switches.ts';

/** the numbers of the channels that have the reading, `0` and `1` of `relay_0` and `relay_1`, in their order */
export function shellyChannels(s: Jsonlist2Device, reading: string): string[] {
  const pattern = new RegExp(`^${reading}_(\\d+)$`);
  return Object.keys(s.Readings)
    .flatMap((name) => pattern.exec(name)?.[1] ?? [])
    .sort((a, b) => Number(a) - Number(b));
}

/**
 * The relays and lights of a Shelly. A dimmer keeps its `pct` while it is off, so only the output
 * says whether it is on. Several channels are one switch or light each, as a command without the
 * number of the channel is refused then. That is left to a homebridgeMapping, if there is one.
 */
export const shelly: Rule = ({ s, target }) => {
  if (s.Internals.TYPE !== 'Shelly' || !hasSet(s, 'on') || !hasSet(s, 'off')) {
    return false;
  }
  if (target.service_name !== undefined && !switchedServices.has(target.service_name)) {
    return false;
  }

  const output = s.Readings.light || shellyChannels(s, 'light').length ? 'light' : 'relay';
  const dimmed = hasSet(s, 'pct');

  if (s.Readings[output]) {
    target.service_name ??= output === 'light' ? 'light' : 'switch';
    target.mappings.On = { reading: output, valueOff: 'off', cmdOn: 'on', cmdOff: 'off' };
    if (dimmed) {
      target.mappings.Brightness = { reading: 'pct', cmd: 'pct', delay: true };
    }
    return true;
  }

  const channels = shellyChannels(s, output);
  if (!channels.length || s.Attributes.homebridgeMapping) {
    return false;
  }

  target.service_name ??= output === 'light' ? 'light' : 'switch';
  target.mappings.On = channels.map((channel) => ({
    reading: `${output}_${channel}`,
    subtype: `${output} ${channel}`,
    valueOff: 'off',
    cmdOn: `on ${channel}`,
    cmdOff: `off ${channel}`,
  }));
  if (dimmed) {
    target.mappings.Brightness = channels.map((channel) => ({
      reading: `pct_${channel}`,
      subtype: `${output} ${channel}`,
      cmd: 'pct',
      cmdSuffix: channel,
      delay: true,
    }));
  }
  return true;
};

/**
 * What a Shelly with several channels measures as a whole, like its voltage, is shown with the
 * first of them. Without a subtype it would get a switch of its own, which switches nothing.
 */
export const shellyMeter: Rule = ({ s, target }) => {
  const channels = target.mappings.On;
  if (s.Internals.TYPE !== 'Shelly' || !Array.isArray(channels)) {
    return false;
  }

  const first = channels[0] as Mapping;
  for (const uuid of Object.values(CustomUUIDs)) {
    const mapping = target.mappings[uuid];
    if (mapping && !Array.isArray(mapping)) {
      mapping.subtype = first.subtype as string;
    }
  }
  return true;
};
