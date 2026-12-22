import * as hap from '@homebridge/hap-nodejs';
import { describe, expect, it } from 'vitest';
import { createLog } from '../../test/support/log.ts';
import { CustomUUIDs } from '../accessory/customCharacteristics.ts';
import { PluginState } from '../state/pluginState.ts';
import { detectMappings, reviseMappings, type DetectionTarget } from './detect.ts';
import type { Jsonlist2Device } from './types.ts';

function detect(device: Partial<Jsonlist2Device> & { TYPE?: string }) {
  const log = createLog();
  const target = { log: log as unknown as DetectionTarget['log'] } as DetectionTarget;
  const s: Jsonlist2Device = {
    Internals: { NAME: 'dev', TYPE: device.TYPE ?? 'dummy' },
    Readings: {},
    Attributes: {},
    PossibleSets: '',
    PossibleAttrs: '',
    ...device,
  };
  const detected = detectMappings(target, s, new PluginState(hap));
  return { detected, target, s, log: log.lines };
}

describe('detectMappings', () => {
  it('lets the first rule that recognises the device name the service', () => {
    // a dimmer that also measures temperature is a light, not a thermometer
    const { target } = detect({ PossibleSets: 'on off pct', Readings: { pct: { Value: '10' }, temperature: { Value: '20' } } });

    expect(target.service_name).toBe('light');
    expect(Object.keys(target.mappings)).toEqual(['On', 'Brightness', 'CurrentTemperature']);
  });

  it('keeps the genericDeviceType over what the rules recognise', () => {
    const { target } = detect({ PossibleSets: 'on off pct', Attributes: { genericDeviceType: 'outlet' } });

    expect(target.service_name).toBe('outlet');
  });

  it('uses the genericDisplayType when there is no genericDeviceType', () => {
    expect(detect({ PossibleSets: 'on off', Attributes: { genericDisplayType: 'light' } }).target.service_name).toBe('light');
  });

  it('skips a device that is to be ignored before it has mappings', () => {
    const { detected, target, log } = detect({ PossibleSets: 'on off', Attributes: { genericDeviceType: 'ignore' } });

    expect(detected).toBe('ignored');
    expect(target.mappings).toBeUndefined();
    expect(log).toEqual(['info ignoring dev']);
  });

  it('skips a device whose genericDeviceType is empty, which names no service', () => {
    const { detected } = detect({ Attributes: { genericDeviceType: '' } });

    expect(detected).toBe('undetected');
  });

  it('takes the genericDisplayType when the genericDeviceType is empty, and ignores a structure then', () => {
    expect(detect({ Attributes: { genericDeviceType: '', genericDisplayType: 'switch' } }).target.service_name).toBe('switch');
    expect(detect({ TYPE: 'structure', Attributes: { genericDeviceType: '' } }).detected).toBe('ignored');
  });

  it('skips a device nothing is recognised of', () => {
    const { detected, target, log } = detect({});

    expect(detected).toBe('undetected');
    expect(target.mappings).toEqual({});
    expect(log).toEqual(['error dev: no service type detected']);
  });

  it('skips the device behind a harmony hub without a word', () => {
    const { detected, log } = detect({ TYPE: 'harmony', Internals: { NAME: 'dev', TYPE: 'harmony', id: '1' }, PossibleSets: 'on off' });

    expect(detected).toBe('ignored');
    expect(log).toEqual([]);
  });

  it('leaves a HMCCU device the HMCCU rule does not know to the other rules', () => {
    const { target } = detect({
      Internals: { NAME: 'dev', TYPE: 'HMCCUCHN', ccutype: 'X' },
      Readings: { '1.ACTUAL_TEMPERATURE': { Value: '20' }, temperature: { Value: '20' } },
    });

    expect(target.service_name).toBe('thermometer');
  });

  it('leaves the position of a HMCCU blind to the HMCCU rule, also with genericDeviceType blind', () => {
    const { target } = detect({
      Internals: { NAME: 'dev', TYPE: 'HMCCUCHN', ccutype: 'HmIP-BROLL', ccurole: 'SHUTTER_VIRTUAL_RECEIVER' },
      Readings: { '4.LEVEL': { Value: '0.5' } },
      Attributes: { genericDeviceType: 'blind' },
      PossibleSets: 'datapoint stop',
    });

    expect(target.service_name).toBe('blind');
    expect(target.mappings.CurrentPosition).toMatchObject({ reading: '4.LEVEL' });
    expect(target.mappings.TargetPosition).toMatchObject({ reading: '4.LEVEL', cmd: 'datapoint 4.LEVEL' });
    expect(target.mappings).toHaveProperty('HoldPosition');
  });

  it('stops a HMCCU blind it knows from its ccurole without genericDeviceType', () => {
    const { target } = detect({
      Internals: { NAME: 'dev', TYPE: 'HMCCUCHN', ccutype: 'HmIP-BROLL', ccurole: 'SHUTTER_VIRTUAL_RECEIVER' },
      Readings: { '4.LEVEL': { Value: '0.5' } },
      PossibleSets: 'up down stop datapoint',
    });

    expect(target.service_name).toBe('blind');
    expect(target.mappings.TargetPosition).toMatchObject({ reading: '4.LEVEL', cmd: 'datapoint 4.LEVEL' });
    expect(target.mappings.HoldPosition).toMatchObject({ cmdOn: 'stop' });
  });

  it('shows the measured VOLTAGE of a HMCCU power meter, not the operating voltage hmccu calls voltage', () => {
    const meter = {
      Internals: { NAME: 'dev', TYPE: 'HMCCUDEV', ccutype: 'HmIP-FSM' },
      Readings: {
        '5.VOLTAGE': { Value: '232.1' },
        '5.POWER': { Value: '31.8' },
        voltage: { Value: '0.0' },
        '4.STATE': { Value: 'on' },
      },
      PossibleSets: 'on:noArg off:noArg',
    };

    expect(detect(meter).target.mappings).toMatchObject({
      [CustomUUIDs.Voltage]: { reading: '5.VOLTAGE' },
      [CustomUUIDs.Power]: { reading: '5.POWER' },
    });
    // a type the HMCCU rule does not map the device as leaves it to the other rules
    expect(detect({ ...meter, Attributes: { genericDeviceType: 'light' } }).target.mappings[CustomUUIDs.Voltage]).toMatchObject({
      reading: '5.VOLTAGE',
    });
    // a device without a measured VOLTAGE keeps showing its operating voltage
    expect(detect({ ...meter, Readings: { voltage: { Value: '3.0' }, '4.STATE': { Value: 'on' } } }).target.mappings[CustomUUIDs.Voltage]).toMatchObject({
      reading: 'voltage',
    });
  });

  it('shows the milliampere of a HMCCU current reading in ampere, whatever the reading is called', () => {
    const meter = {
      Internals: { NAME: 'dev', TYPE: 'HMCCUCHN', ccutype: 'HmIP-PSM' },
      Attributes: { ccureadingformat: 'datapointlc' },
      Readings: { state: { Value: 'on' }, current: { Value: '190' }, power: { Value: '44.1' }, voltage: { Value: '231.0' } },
      PossibleSets: 'on:noArg off:noArg',
    };

    expect(detect(meter).target.mappings[CustomUUIDs.Current]).toMatchObject({ reading: 'current', factor: 0.001 });
    expect(detect({ ...meter, Readings: { state: { Value: 'on' }, '6.CURRENT': { Value: '190' } } }).target.mappings[CustomUUIDs.Current]).toMatchObject({
      reading: '6.CURRENT',
      factor: 0.001,
    });
    // a device of another type keeps its current in ampere
    expect(detect({ ...meter, Internals: { NAME: 'dev', TYPE: 'dummy' } }).target.mappings[CustomUUIDs.Current]).toMatchObject({ factor: 1 });
  });

  it('takes a blind that is set with pct for a blind, unless its type says otherwise', () => {
    const blind = { PossibleSets: 'on off pct', Readings: { pct: { Value: '40' } }, Attributes: { subType: 'blindActuator' } };

    expect(detect(blind).target.service_name).toBe('blind');
    expect(detect({ ...blind, Attributes: { ...blind.Attributes, genericDeviceType: 'light' } }).target.service_name).toBe('light');
  });
});

describe('a blind or window without a reading of its movement', () => {
  it('stands still, and is not closing for good', () => {
    const blind = { PossibleSets: 'pct:slider,0,1,100', Readings: { pct: { Value: '40' } }, Attributes: { genericDeviceType: 'blind' } };
    const somfy = {
      TYPE: 'SOMFY',
      Internals: { NAME: 'dev', TYPE: 'SOMFY' },
      PossibleSets: 'position:slider,0,10,100',
      Readings: { position: { Value: '40' } },
    };

    for (const device of [blind, somfy, { ...blind, Attributes: { genericDeviceType: 'window' } }, { Attributes: { genericDeviceType: 'window' } }]) {
      expect(detect(device).target.mappings.PositionState, JSON.stringify(device)).toEqual({ default: 'STOPPED' });
    }
    expect(detect({ Attributes: { model: 'HM-SEC-WIN' }, Readings: { state: { Value: '20' } } }).target.mappings.PositionState).toEqual({ default: 'STOPPED' });
  });

  it('follows the reading of its movement where it has one', () => {
    const { target } = detect({ PossibleSets: 'pct', Readings: { pct: { Value: '40' }, motor: { Value: 'up' } }, Attributes: { genericDeviceType: 'blind' } });

    expect(target.mappings.PositionState).toMatchObject({ reading: 'motor' });
  });
});

describe('a window', () => {
  const skylight = { PossibleSets: 'pct:slider,0,1,100', Readings: { pct: { Value: '10' } }, Attributes: { genericDeviceType: 'window' } };

  it('that is set with pct gets its position from pct and no brightness', () => {
    const { target, s } = detect(skylight);
    reviseMappings(target, s);

    expect(target.service_name).toBe('window');
    expect(target.mappings).toEqual({
      CurrentPosition: { reading: 'pct' },
      TargetPosition: { reading: 'pct', cmd: 'pct', delay: true },
      PositionState: { default: 'STOPPED' },
    });
  });

  it('has no brightness with any command a dimmer is set with', () => {
    for (const PossibleSets of ['on off dim:slider,0,1,99', 'on off dim06% dim100%', 'on off bri:slider,0,1,254']) {
      expect(detect({ ...skylight, PossibleSets }).target.mappings, PossibleSets).not.toHaveProperty('Brightness');
    }
  });

  it('leaves the brightness of what is no window alone', () => {
    expect(detect({ ...skylight, Attributes: {} }).target.mappings).toHaveProperty('Brightness');
  });
});

describe('a switch with a setList of two commands', () => {
  it('leaves their FHEMWEB widget out of the commands and the value it is on at', () => {
    const { target } = detect({ PossibleSets: 'auf zu', Attributes: { setList: 'auf:noArg zu:noArg' }, Readings: { state: { Value: 'auf' } } });

    expect(target.service_name).toBe('switch');
    expect(target.mappings.On).toEqual({ reading: 'state', valueOn: 'auf', cmdOn: 'auf', cmdOff: 'zu' });
  });

  it.each(['light', 'outlet'])('is switched with them when its genericDeviceType is %s', (genericDeviceType) => {
    const { target, s } = detect({ PossibleSets: 'ein aus', Attributes: { setList: 'ein aus', genericDeviceType }, Readings: { state: { Value: 'ein' } } });
    reviseMappings(target, s);

    expect(target.service_name).toBe(genericDeviceType);
    expect(target.mappings.On).toEqual({ reading: 'state', valueOn: 'ein', cmdOn: 'ein', cmdOff: 'aus' });
  });

  it.each(['contact', 'thermometer', 'security'])('gives no switch to a %s', (genericDeviceType) => {
    const { target, s } = detect({
      PossibleSets: 'open closed',
      Attributes: { setList: 'open closed', genericDeviceType },
      Readings: { state: { Value: 'open' } },
    });
    reviseMappings(target, s);

    expect(target.service_name).toBe(genericDeviceType);
    expect(target.mappings).not.toHaveProperty('On');
  });
});

describe('a garage door', () => {
  const door = (device: Parameters<typeof detect>[0]) => {
    const { target, s } = detect({ ...device, Attributes: { genericDeviceType: 'garage', ...device.Attributes } });
    reviseMappings(target, s);
    return target;
  };

  it('that is a contact follows it, which a contact sensor does not show', () => {
    const contacts: Parameters<typeof detect>[0][] = [
      { TYPE: 'CUL_FHTTK', Readings: { Window: { Value: 'Closed' } } },
      { TYPE: 'CUL_HM', Readings: { contact: { Value: 'closed' } }, Attributes: { subType: 'threeStateSensor' } },
    ];
    for (const contact of contacts) {
      const target = door({ ...contact, Attributes: { ...contact.Attributes, genericDeviceType: 'GarageDoorOpener' } });

      expect(target.mappings.CurrentDoorState, contact.TYPE).toMatchObject({ values: [expect.stringContaining(':CLOSED'), '/.*/:OPEN'] });
      expect(target.mappings.TargetDoorState, contact.TYPE).toMatchObject({ readOnly: true });
      expect(detect(contact).target.mappings.CurrentDoorState, contact.TYPE).toBeUndefined();
    }
  });

  it('without a setList follows its state and is set on and off', () => {
    const target = door({ TYPE: 'CUL_HM', PossibleSets: 'on off toggle:noArg', Readings: { state: { Value: 'off' } } });

    expect(target.service_name).toBe('garage');
    expect(Object.keys(target.mappings)).toEqual(['CurrentDoorState', 'TargetDoorState']);
    expect(target.mappings.CurrentDoorState).toMatchObject({ reading: 'state' });
    expect(target.mappings.TargetDoorState).toEqual({ reading: 'state', values: ['/^(open|on)/:OPEN', '/.*/:CLOSED'], cmds: ['OPEN:on', 'CLOSED:off'] });
  });

  it('with a setList of more than two commands is set with open and close', () => {
    const target = door({ PossibleSets: 'open close stop', Attributes: { setList: 'open close stop' }, Readings: { state: { Value: 'close' } } });

    expect(target.mappings.TargetDoorState).toMatchObject({ reading: 'state', cmds: ['OPEN:open', 'CLOSED:close'] });
  });

  it('with a setList of two commands leaves their FHEMWEB widget out', () => {
    const target = door({ PossibleSets: 'open close', Attributes: { setList: 'open:noArg close:noArg' }, Readings: { state: { Value: 'open' } } });

    expect(target.mappings.CurrentDoorState).toEqual({ reading: 'state', values: ['open:OPEN', 'close:CLOSED'] });
    expect(target.mappings.TargetDoorState).toEqual({ reading: 'state', values: ['open:OPEN', 'close:CLOSED'], cmds: ['OPEN:open', 'CLOSED:close'] });
  });

  it('follows its doorState reading where it has one', () => {
    const target = door({ PossibleSets: 'open close', Readings: { doorState: { Value: 'closed' } } });

    expect(target.mappings.CurrentDoorState).toMatchObject({ reading: 'doorState' });
    expect(target.mappings.TargetDoorState).toMatchObject({ reading: 'doorState', cmds: ['OPEN:open', 'CLOSED:close'] });
  });

  it('that the device has no command for only follows it, and keeps its switch', () => {
    const { target, s } = detect({ Attributes: { genericDeviceType: 'garage' }, Readings: { doorState: { Value: 'closed' } } });
    target.mappings.On = { reading: 'relay', cmdOn: 'relay on', cmdOff: 'relay off' };

    reviseMappings(target, s);

    expect(target.mappings.TargetDoorState).toMatchObject({ reading: 'doorState', readOnly: true });
    expect(target.mappings).toHaveProperty('On');
  });
});

describe('an FS20 dimmer', () => {
  const step = (percent: number) => {
    const { target } = detect({ PossibleSets: 'on off dim06% dim50% dim100%', Readings: { state: { Value: 'dim50%' } } });
    return (target.mappings.Brightness as { homekit2reading: (value: number) => unknown }).homekit2reading(percent);
  };

  it.each([
    [0, 'off'],
    [1, 'dim06%'],
    [6, 'dim06%'],
    [9, 'dim06%'],
    [10, 'dim12%'],
    [25, 'dim25%'],
    [50, 'dim50%'],
    [53, 'dim50%'],
    [54, 'dim56%'],
    [75, 'dim75%'],
    [96, 'dim93%'],
    [97, 'dim100%'],
    [100, 'dim100%'],
  ])('sends a brightness of %i as %s, the nearest of its sixteen steps', (percent, command) => {
    expect(step(percent)).toBe(command);
  });

  it('reads back the step it sent', () => {
    const { target } = detect({ PossibleSets: 'on off dim06% dim50% dim100%', Readings: { state: { Value: 'dim50%' } } });
    const brightness = target.mappings.Brightness as { reading2homekit: (value: string) => number; homekit2reading: (value: number) => string };

    for (const percent of [6, 12, 18, 25, 31, 37, 43, 50, 56, 62, 68, 75, 81, 87, 93, 100]) {
      expect(brightness.reading2homekit(brightness.homekit2reading(percent)), `${percent}`).toBe(percent);
    }
  });
});

describe('reviseMappings', () => {
  it('takes the switch away from what has a position', () => {
    const { target, s } = detect({ PossibleSets: 'on off pct', Attributes: { subType: 'blindActuator' } });
    expect(target.mappings).toHaveProperty('On');

    reviseMappings(target, s);

    expect(Object.keys(target.mappings)).toEqual(['CurrentPosition', 'TargetPosition', 'PositionState']);
  });

  it('takes the target temperature away when the device has no command for it', () => {
    const { target, s, log } = detect({ Attributes: { genericDeviceType: 'thermostat' } });
    target.mappings.TargetTemperature = { cmd: 'desired-temp 5' };

    reviseMappings(target, s);

    expect(target.mappings).not.toHaveProperty('TargetTemperature');
    expect(log.at(-1)).toBe('error dev is NOT a thermostat. set command for target temperature missing: desired-temp 5');
  });

  it('keeps a target temperature command the user mapped, also when the device does not list it', () => {
    const { target, s } = detect({ PossibleSets: '', Attributes: { genericDeviceType: 'thermostat' } });
    target.mappings.TargetTemperature = { reading: 'target', cmd: 'target' };

    reviseMappings(target, s, true);

    expect(target.mappings.TargetTemperature).toEqual({ reading: 'target', cmd: 'target' });
  });
});
