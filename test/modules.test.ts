// what HomeKit shows for the devices of single fhem modules, and what fhem is sent for it: the
// words, directions and units each module has of its own
import { describe, expect, it } from 'vitest';
import { device, type DeviceOptions } from './support/devices.ts';
import { createWorld } from './support/subject.ts';
import type { FhemDevice, Mapping } from './support/types.ts';

/** the accessory of the device, with what it shows and what it sends by the name of the characteristic */
function accessoryOf(s: FhemDevice) {
  const world = createWorld();
  const accessory = world.accessory(s);
  const mapping = (characteristic: string, index = 0): Mapping => {
    const entry = accessory.mappings[characteristic];
    const found = Array.isArray(entry) ? entry[index] : index === 0 ? entry : undefined;
    if (!found) {
      throw new Error(`no ${characteristic} among ${Object.keys(accessory.mappings).join(', ')}`);
    }
    return found;
  };
  return {
    world,
    accessory,
    type: accessory.service_name,
    mapping,
    /** the value for HomeKit, of the reading the device came with or of another one */
    shows: (characteristic: string, reading?: string, index = 0) =>
      reading === undefined ? mapping(characteristic, index).cached : world.toHomekit(mapping(characteristic, index), reading),
    sends: (characteristic: string, value: unknown, index = 0) => {
      world.sent.length = 0;
      accessory.command(mapping(characteristic, index), value);
      return world.sent.join('; ');
    },
  };
}

const of = (options: DeviceOptions) => accessoryOf(device(options));

describe('the setList of a MQTT2_DEVICE', () => {
  const setList = 'open:noArg cmnd/gate/power open\nclose:noArg cmnd/gate/power close';

  it('has one command in each line, before its topic', () => {
    const gate = of({
      Internals: { TYPE: 'MQTT2_DEVICE' },
      Attributes: { genericDeviceType: 'garage', setList },
      PossibleSets: 'open:noArg close:noArg',
      Readings: { state: 'close' },
    });

    expect(gate.shows('CurrentDoorState')).toBe(1);
    expect(gate.sends('TargetDoorState', 0)).toBe('set test open');
  });

  it('makes no switch of a command and its topic', () => {
    const { accessory } = of({
      Internals: { TYPE: 'MQTT2_DEVICE' },
      Attributes: { setList: 'volume:slider,0,1,100 cmnd/radio/volume' },
      PossibleSets: 'volume',
    });

    expect(accessory.service_name).toBeUndefined();
  });

  it('is split at any white space for other devices', () => {
    const dummy = of({ Attributes: { setList: ' auf:noArg\n  zu:noArg ' }, PossibleSets: 'auf zu', Readings: { state: 'auf' } });

    expect([dummy.sends('On', true), dummy.sends('On', false)]).toEqual(['set test auf', 'set test zu']);
  });
});

describe('a device that says whether it can be reached', () => {
  it('says it with a number or with a word', () => {
    const lamp = of({ PossibleSets: 'on off', Readings: { state: 'on', reachable: '1' } });

    expect(['1', 'true', 'online', '0', 'false', 'offline', ''].map((reading) => lamp.shows('Reachable', reading))).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
  });
});
