// Shelly devices. the module has a reading for the output of each channel: `relay` or `light` for
// a device with one, `relay_0`, `relay_1` and so on for one with more. the state only repeats it for
// a device with one channel, and says `OK` for the others and `Error: ...` when it is not reached.
import { CustomUUIDs } from '../../accessory/customCharacteristics.ts';
import type { Mapping } from '../../mapping/types.ts';
import type { DetectionTarget, Rule } from '../detect.ts';
import { hasSet, isMappedByUser } from '../inspect.ts';
import type { Jsonlist2Device } from '../types.ts';
import { switchedServices } from './switches.ts';

/** the numbers of the channels that have the reading, `0` and `1` of `relay_0` and `relay_1`, in their order */
export function shellyChannels(s: Jsonlist2Device, reading: string): string[] {
  const pattern = new RegExp(`^${reading}_(\\d+)$`);
  return Object.keys(s.Readings)
    .flatMap((name) => pattern.exec(name)?.[1] ?? [])
    .sort((a, b) => Number(a) - Number(b));
}

/** makes kWh of the energy. without its attribute showunits the module counts in watt hours, and does not say so. */
export function energyFactor(energy: string): number {
  return /^[\d.]+( Wh)?$/.test(energy) ? 0.001 : 1;
}

/**
 * The relays and lights of a Shelly. A dimmer keeps its `pct` while it is off, so only the output
 * says whether it is on. Several channels are one switch or light each, as a command without the
 * number of the channel is refused then. That is left to a homebridgeMapping that says what is switched.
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
  if (!channels.length || isMappedByUser(s, 'On') || isMappedByUser(s, 'Brightness')) {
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

/** what each channel can measure */
const measurements = [
  ['power', 'Power'],
  ['energy', 'Energy'],
  ['current', 'Current'],
  ['voltage', 'Voltage'],
] as const;

/**
 * What the channels of a Shelly measure, in readings like `power_0`, is shown with each of them.
 * What the homebridgeMapping names is left to it.
 */
export const shellyMeter: Rule = ({ s, target }) => {
  const channels = channelsOf(s, target);
  if (!channels) {
    return false;
  }

  for (const [reading, name] of measurements) {
    const uuid = CustomUUIDs[name];
    if (isMappedByUser(s, name) || isMappedByUser(s, uuid)) {
      continue;
    }
    const measured = channels.flatMap(({ reading: output, subtype }): Mapping[] => {
      const channel = `${reading}_${channelNumber(output)}`;
      const value = s.Readings[channel]?.Value;
      if (value === undefined) {
        return [];
      }
      return [{ name, reading: channel, subtype, format: 'FLOAT', factor: reading === 'energy' ? energyFactor(value) : 1 }];
    });

    if (measured.length) {
      target.mappings[uuid] = measured;
    }
  }
  return true;
};

/**
 * What a Shelly with several channels measures as a whole, like its voltage, is shown with the
 * first, and a reading like `power_1` that the homebridgeMapping names with its channel. Without
 * a subtype it would need a switch of its own, which switches nothing. Run once the
 * homebridgeMapping attribute was applied.
 */
export function placeShellyMeter(target: DetectionTarget, s: Jsonlist2Device): void {
  const channels = channelsOf(s, target);
  for (const [, name] of channels ? measurements : []) {
    const whole = target.mappings[CustomUUIDs[name]];
    if (whole && !Array.isArray(whole) && whole.subtype === undefined) {
      const number = channelNumber(whole.reading);
      const own = number === undefined ? undefined : channels?.find(({ reading }) => channelNumber(reading) === number);
      whole.subtype = (own ?? channels?.[0])?.subtype;
    }
  }
}

/** the number at the end of a reading like `power_1` */
const channelNumber = (reading: string | undefined): string | undefined => /_(\d+)$/.exec(reading ?? '')?.[1];

/** the blinds, relays or lights of a Shelly that has several */
function channelsOf(s: Jsonlist2Device, target: DetectionTarget): Mapping[] | undefined {
  // a blind still has the On of its commands during the detection
  const channels = target.mappings.CurrentPosition ?? target.mappings.On;
  return s.Internals.TYPE === 'Shelly' && Array.isArray(channels) ? channels : undefined;
}
