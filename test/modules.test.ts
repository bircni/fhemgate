// what HomeKit shows for the devices of single fhem modules, and what fhem is sent for it: the
// words, directions and units each module has of its own
import { describe, expect, it } from 'vitest';
import { device, fixtureDevice, hmccuDevice, type DeviceOptions } from './support/devices.ts';
import { createWorld, customUUIDs } from './support/subject.ts';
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
    has: (characteristic: string) => accessory.mappings[characteristic] !== undefined,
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
const fixture = (id: string, change?: (s: FhemDevice) => void) => accessoryOf(fixtureDevice(id, change));

describe('a Shelly', () => {
  it('is on as its relay says, also while its state reports an error', () => {
    const relay = fixture('switch/shelly-relay');

    expect(relay.type).toBe('switch');
    expect(relay.shows('On')).toBe(false);
    expect(relay.shows('On', 'on')).toBe(true);
    expect(relay.sends('On', true)).toBe('set shelly_relay on');
  });

  it('that is a dimmer is off while its light is, whatever brightness it keeps', () => {
    const dimmer = fixture('dimmer/shelly-dimmer-off');

    expect(dimmer.type).toBe('light');
    expect([dimmer.shows('On'), dimmer.shows('Brightness')]).toEqual([false, 60]);
  });

  it('with two relays is two switches, each set by the number of its channel', () => {
    const relays = fixture('switch/shelly-two-relays');

    expect([relays.shows('On', undefined, 0), relays.shows('On', undefined, 1)]).toEqual([true, false]);
    expect([relays.sends('On', false, 0), relays.sends('On', true, 1)]).toEqual(['set shelly_two_relays off 0', 'set shelly_two_relays on 1']);
    expect(
      relays.accessory
        .getServices()
        .slice(1)
        .map((service) => service.subtype),
    ).toEqual(['relay 0', 'relay 1']);
  });

  it('with several channels is left to its homebridgeMapping, if it has one', () => {
    const relays = fixture('switch/shelly-two-relays-with-mapping');

    expect(relays.accessory.mappings.On).not.toBeInstanceOf(Array);
    expect(relays.sends('On', true)).toBe('set shelly_two_relays_with_mapping on 1');
  });

  it('keeps what its genericDeviceType says it is', () => {
    const outlet = fixture('switch/shelly-two-relays', (s) => (s.Attributes.genericDeviceType = 'outlet'));
    const garage = fixture('switch/shelly-relay', (s) => (s.Attributes.genericDeviceType = 'garage'));

    expect(outlet.type).toBe('outlet');
    expect(outlet.accessory.mappings.On).toHaveLength(2);
    expect(garage.type).toBe('garage');
    expect(garage.has('On')).toBe(false);
  });

  it('counts its energy in watt hours, and says so only with showunits', () => {
    const energy = (value: string) => fixture('switch/shelly-relay', (s) => (s.Readings.energy = { Value: value })).shows(customUUIDs.Energy);

    expect(energy('1250')).toBe(1.25);
    expect(energy('1250.0 Wh')).toBe(1.25);
    expect(energy('1.25 kWh')).toBe(1.25);
  });

  it('that drives a blind says so in its state', () => {
    const roller = fixture('blind/shelly-roller');

    expect(roller.type).toBe('blind');
    expect(['drive-up', 'drive-down', 'pct-30', 'stopped'].map((state) => roller.shows('PositionState', state))).toEqual([1, 0, 2, 2]);
    // the module does not know the position before the first calibration
    expect(roller.shows('CurrentPosition', 'unknown')).toBeUndefined();
  });
});

describe('the position of a blind', () => {
  // the reading while the blind is a quarter open, and the command that opens it a quarter
  it.each([
    ['blind/shelly-roller', '25', 'set shelly_roller pct 25'],
    ['blind/shelly-roller-closed-100', '75', 'set shelly_roller_closed_100 pct 75'],
    ['blind/rollo', '75', 'set rollo pct 75'],
    ['blind/rollo-homekit', '25', 'set rollo_homekit pct 25'],
    ['blind/mqtt2-zigbee-cover', '25', 'set mqtt2_zigbee_cover pct 25'],
    ['blind/enocean-fsb', '75', 'set enocean_fsb position 75'],
    ['blind/tahoma-shutter', '75', 'set tahoma_shutter dim 75'],
    ['blind/siro-position', '75', 'set siro_position position 75'],
  ])('of %s counts how far it is open', (id, reading, command) => {
    const blind = fixture(id);

    expect(blind.type).toBe('blind');
    expect([blind.shows('CurrentPosition', reading), blind.shows('TargetPosition', reading)]).toEqual([25, 25]);
    expect(blind.sends('TargetPosition', 25)).toBe(command);
    expect(blind.sends('HoldPosition', true)).toMatch(/ stop$/);
    expect([blind.has('On'), blind.has('Brightness')]).toEqual([false, false]);
  });

  it('of a tahoma with levelInvert is not turned round twice', () => {
    expect(fixture('blind/tahoma-shutter', (s) => (s.Attributes.levelInvert = '1')).shows('CurrentPosition', '25')).toBe(25);
    expect(fixture('blind/tahoma-shutter', (s) => (s.Attributes.levelInvert = '0')).shows('CurrentPosition', '75')).toBe(25);
  });

  it.each([
    ['blind/rollo', 'pct'],
    ['blind/enocean-fsb', 'position'],
    ['blind/siro-position', 'position'],
  ])('of %s that its homebridgeMapping turns round already is not turned round twice', (id, reading) => {
    const position = (parameters: string) =>
      fixture(id, (s) => {
        s.Attributes.genericDeviceType = 'blind';
        s.Attributes.homebridgeMapping = `CurrentPosition=${parameters} TargetPosition=${parameters}`;
      });
    const byFunction = position(`${reading},reading2homekit={return(100-orig)},homekit2reading={return(100-orig)}`);
    const asItIs = position(reading);
    // only the accessory that was made last records what it sends
    const byParameter = position(`${reading},invert`);

    expect([byFunction, byParameter, asItIs].map((blind) => blind.shows('CurrentPosition', '75'))).toEqual([25, 25, 75]);
    expect(byParameter.sends('TargetPosition', 25)).toMatch(/ 75$/);
  });

  it('of a Shelly with two is one blind each', () => {
    const blinds = fixture('blind/shelly-two-rollers');

    expect([blinds.shows('CurrentPosition', undefined, 0), blinds.shows('CurrentPosition', undefined, 1)]).toEqual([100, 20]);
    expect(blinds.sends('TargetPosition', 40, 1)).toBe('set shelly_two_rollers pct 40 1');
    expect(blinds.sends('HoldPosition', true, 0)).toBe('set shelly_two_rollers stop 0');
  });

  it('leaves a dimmer a dimmer, which has stop, up and down as well', () => {
    const dimmer = of({ Internals: { TYPE: 'CUL_HM' }, PossibleSets: 'on off up down stop pct:slider,0,1,100', Readings: { pct: '30' } });

    expect(dimmer.type).toBe('light');
    expect(dimmer.shows('Brightness')).toBe(30);
  });

  it('is only looked for without a genericDeviceType that says something else', () => {
    expect(fixture('blind/mqtt2-zigbee-cover', (s) => (s.Attributes.genericDeviceType = 'switch')).type).toBe('switch');
  });
});

describe('a blind that is only opened and closed', () => {
  const blind = (PossibleSets: string, state: string, Attributes: Record<string, string> = {}) =>
    of({ PossibleSets, Readings: { state }, Attributes: { genericDeviceType: 'blind', ...Attributes } });

  it('goes to the end that is nearer', () => {
    const shutter = blind('open close stop', 'open');

    expect([0, 49, 50, 100].map((position) => shutter.sends('TargetPosition', position))).toEqual([
      'set test close',
      'set test close',
      'set test open',
      'set test open',
    ]);
  });

  it('stands where its state says', () => {
    const shutter = blind('open:noArg closed:noArg stop:noArg', 'open');

    expect(['open', 'OPEN', 'closed', 'close', 'stop', 'stopped'].map((state) => shutter.shows('CurrentPosition', state))).toEqual([100, 100, 0, 0, 50, 50]);
    expect(shutter.sends('TargetPosition', 0)).toBe('set test closed');
  });

  it('knows up and down', () => {
    const shutter = blind('up down stop', 'down');

    expect(shutter.shows('CurrentPosition')).toBe(0);
    expect(shutter.sends('TargetPosition', 100)).toBe('set test up');
  });

  it('is moved as its homebridgeMapping says, if it has one', () => {
    const shutter = blind('up down level', 'down', { homebridgeMapping: 'CurrentPosition=level TargetPosition=level::level' });

    expect(shutter.sends('TargetPosition', 30)).toBe('set test level 30');
  });
});

describe('a dimmer', () => {
  it('of zigbee2mqtt is dimmed in the range its widget gives', () => {
    const light = fixture('dimmer/mqtt2-zigbee-dimmer');

    expect(light.type).toBe('light');
    expect(['255', '127', '0'].map((level) => light.shows('Brightness', level))).toEqual([100, 50, 0]);
    expect(light.sends('Brightness', 50)).toBe('set mqtt2_zigbee_dimmer brightness 128');
  });

  it('of zigbee2mqtt keeps the brightness its homebridgeMapping gives it, as the templates of fhem write it', () => {
    const template = 'Brightness=brightness::brightness,maxValue=100,max=100,factor=0.39216,delay=true';
    const light = fixture('dimmer/mqtt2-zigbee-dimmer', (s) => {
      s.Attributes.genericDeviceType = 'light';
      s.Attributes.homebridgeMapping = template;
    });

    expect(light.shows('Brightness', '255')).toBe(100);
    expect(light.sends('Brightness', 100)).toBe('set mqtt2_zigbee_dimmer brightness 255');
  });

  it('of zigbee2mqtt with a colour is dimmed by its brightness, not by its colour', () => {
    const light = fixture('dimmer/mqtt2-zigbee-dimmer', (s) => {
      s.PossibleSets += ' rgb:colorpicker,RGB';
      s.Readings.rgb = { Value: 'FF8000' };
    });

    expect(light.sends('Brightness', 100)).toBe('set mqtt2_zigbee_dimmer brightness 255');
    expect(light.shows('Hue')).toBe(30);
  });

  it('is no lamp for a brightness alone when it is no MQTT device', () => {
    const tablet = of({ Internals: { TYPE: 'FULLY' }, PossibleSets: 'on off brightness:slider,0,1,255', Readings: { state: 'on', brightness: '90' } });

    expect(tablet.type).toBe('switch');
  });

  it('of EnOcean is dimmed by its dim reading', () => {
    const light = fixture('dimmer/enocean-dimmer');

    expect([light.type, light.shows('On'), light.shows('Brightness')]).toEqual(['light', true, 35]);
    expect(light.sends('Brightness', 80)).toBe('set enocean_dimmer dim 80');
  });

  it('of EnOcean that counts to 255 is scaled', () => {
    const light = fixture('dimmer/enocean-dimmer', (s) => (s.PossibleSets = 'dim:slider,0,5,255 on:noArg off:noArg'));

    expect(light.shows('Brightness', '255')).toBe(100);
    expect(light.sends('Brightness', 100)).toBe('set enocean_dimmer dim 255');
  });
});

describe('a sensor', () => {
  it.each([
    ['sensor/hue-water', 'LeakSensor', 'LeakDetected', { '0': 0, '1': 1 }],
    ['sensor/hue-presence', 'MotionSensor', 'MotionDetected', { motion: true, nomotion: false }],
    ['sensor/hue-openclose', 'ContactSensor', 'ContactSensorState', { open: 1, closed: 0 }],
    ['sensor/mqtt2-zigbee-contact', 'ContactSensor', 'ContactSensorState', { true: 0, false: 1 }],
    ['sensor/mqtt2-zigbee-motion', 'MotionSensor', 'MotionDetected', { true: true, false: false }],
    ['sensor/mqtt2-zigbee-leak', 'LeakSensor', 'LeakDetected', { true: 1, false: 0 }],
    ['sensor/cul_hm-motion', 'MotionSensor', 'MotionDetected', { on: true, 'on (to vccu)': true, off: false, '-': false }],
    ['sensor/cul_hm-smoke', 'SmokeSensor', 'SmokeDetected', { off: 0, 'smoke-alarm': 1, 'smoke-forward': 1, 'smoke-Alarm_02': 1 }],
    ['sensor/cul_hm-water', 'LeakSensor', 'LeakDetected', { dry: 0, 'dry (to vccu)': 0, damp: 1, wet: 1 }],
    ['sensor/enocean-contact', 'ContactSensor', 'ContactSensorState', { open: 1, closed: 0 }],
    ['sensor/enocean-occupancy', 'MotionSensor', 'MotionDetected', { on: true, off: false }],
  ])('%s is a %s', (id, service, characteristic, values) => {
    const sensor = fixture(id);

    expect(sensor.type).toBe(service);
    for (const [reading, value] of Object.entries(values)) {
      expect(sensor.shows(characteristic, reading), reading).toBe(value);
    }
  });

  it.each([
    ['windowHandle', 'ContactSensor', 'ContactSensorState', { closed: 0, open: 1, tilted: 1, open_from_tilted: 1 }],
    ['smokeDetector.02', 'SmokeSensor', 'SmokeDetected', { 'smoke-alarm': 1, off: 0 }],
    ['FRW', 'SmokeSensor', 'SmokeDetected', { 'smoke-alarm': 1, off: 0 }],
    ['liquidLeakage.51', 'LeakSensor', 'LeakDetected', { wet: 1, dry: 0 }],
  ])('of EnOcean with the subType %s is a %s', (subType, service, characteristic, values) => {
    const sensor = of({ Internals: { TYPE: 'EnOcean' }, Attributes: { subType }, Readings: { state: 'off' } });

    expect(sensor.type).toBe(service);
    for (const [reading, value] of Object.entries(values)) {
      expect(sensor.shows(characteristic, reading), reading).toBe(value);
    }
  });

  it.each([
    ['ZHAFire', { state: 'fire' }, 'SmokeSensor', 'SmokeDetected', 1],
    ['ZHACarbonMonoxide', { state: 'x', carbonmonoxide: '1' }, 'CarbonMonoxideSensor', 'CarbonMonoxideDetected', 1],
    ['CLIPOpenClose', { state: 'closed' }, 'ContactSensor', 'ContactSensorState', 0],
  ])('of a hue bridge with the type %s is recognised', (type, Readings, service, characteristic, value) => {
    const sensor = of({ Internals: { TYPE: 'HUEDevice', type }, Readings });

    expect([sensor.type, sensor.shows(characteristic)]).toEqual([service, value]);
  });

  it('that a lamp or a plug also has leaves it a switch', () => {
    const plug = of({ Internals: { TYPE: 'MQTT2_DEVICE' }, PossibleSets: 'on off', Readings: { state: 'on', occupancy: 'true' } });

    expect(plug.type).toBe('switch');
    expect(plug.has('MotionDetected')).toBe(false);
  });

  it('that a water detector is not is still a contact', () => {
    const contact = of({ Internals: { TYPE: 'CUL_HM' }, Attributes: { subType: 'threeStateSensor', model: 'HM-SEC-RHS' }, Readings: { contact: 'closed' } });

    expect([contact.type, contact.shows('ContactSensorState')]).toEqual(['ContactSensor', 0]);
  });

  it('keeps the contact its genericDeviceType asks for, also for a water detector', () => {
    const contact = fixture('sensor/cul_hm-water', (s) => (s.Attributes.genericDeviceType = 'contact'));

    expect(contact.type).toBe('contact');
    expect(contact.has('LeakDetected')).toBe(false);
    expect(contact.has('ContactSensorState')).toBe(true);
  });

  it('keeps what its homebridgeMapping says of it', () => {
    const sensor = fixture('sensor/mqtt2-zigbee-contact', (s) => {
      s.Attributes.genericDeviceType = 'contact';
      s.Attributes.homebridgeMapping = 'ContactSensorState=contact,valueOn=x,threshold=5';
    });

    expect(sensor.mapping('ContactSensorState')).toMatchObject({ reading: 'contact', valueOn: 'x', threshold: '5' });
    expect(sensor.mapping('ContactSensorState').values).toBeUndefined();
  });

  it('shows its brightness as a light sensor of its own', () => {
    const { accessory } = fixture('sensor/mqtt2-zigbee-motion');

    expect(
      accessory
        .getServices()
        .slice(1)
        .map((service) => service.constructor.name),
    ).toEqual(['MotionSensor', 'LightSensor', 'Battery']);
  });
});

describe('a genericDeviceType that names a sensor', () => {
  it.each([
    ['contact', { state: 'closed' }, 'ContactSensorState', 0],
    ['ContactSensor', { state: 'offen' }, 'ContactSensorState', 1],
    ['motion', { state: 'on' }, 'MotionDetected', true],
    ['MotionSensor', { state: 'x', motion: 'off' }, 'MotionDetected', false],
    ['presence', { state: 'absent' }, 'OccupancyDetected', 0],
    ['OccupancySensor', { state: 'x', presence: 'true' }, 'OccupancyDetected', 1],
    ['smoke', { state: 'off' }, 'SmokeDetected', 0],
    ['leak', { state: 'wet' }, 'LeakDetected', 1],
  ])('%s takes it from the reading of %j', (genericDeviceType, Readings, characteristic, value) => {
    const sensor = of({ Attributes: { genericDeviceType }, Readings });

    expect(sensor.shows(characteristic)).toBe(value);
    expect(sensor.accessory.getServices()).toHaveLength(2);
    expect(sensor.world.log.errors()).toEqual([]);
  });

  it('says so when it can not tell open from closed', () => {
    const contact = of({ Attributes: { genericDeviceType: 'contact' }, Readings: { state: 'on' } });

    expect(contact.shows('ContactSensorState')).toBeUndefined();
    expect(contact.world.log.lines).toContain('warn test-state value on not handled in values');
  });
});

describe('the battery', () => {
  const battery = (Readings: Record<string, string>, TYPE = 'dummy') => {
    const found = of({ Internals: { TYPE }, Attributes: { genericDeviceType: 'switch' }, Readings });
    return [found.has('BatteryLevel') ? found.shows('BatteryLevel') : undefined, found.has('StatusLowBattery') ? found.shows('StatusLowBattery') : undefined];
  };

  it.each([
    [{ battery: 'ok' }, [undefined, 0]],
    [{ battery: 'low' }, [undefined, 1]],
    [{ battery: '15 %' }, [15, 1]],
    [{ battery: 'ok', batteryPercent: '90' }, [90, 0]],
    [{ batteryState: 'low', batteryPercent: '30' }, [30, 1]],
    [{ batteryState: 'unknown' }, [undefined, 0]],
    [{ batteryPercent: '12' }, [12, 1]],
    [{ batteryPercent: 'unknown' }, [undefined, undefined]],
  ])('of %j', (readings, shown) => {
    expect(battery(readings as Record<string, string>)).toEqual(shown);
  });

  it('of pilight is fine at 1, which is no percentage', () => {
    expect(battery({ battery: '1' }, 'pilight_temp')).toEqual([undefined, 0]);
    expect(battery({ battery: '0' }, 'pilight_temp')).toEqual([undefined, 1]);
  });

  it('that is measured in millivolt is shown in volt', () => {
    expect(fixture('sensor/mqtt2-zigbee-contact').shows(customUUIDs.Voltage)).toBe(3.005);
    expect(of({ PossibleSets: 'on off', Readings: { state: 'on', voltage: '231.4' } }).shows(customUUIDs.Voltage)).toBe(231.4);
  });
});

describe('a lock', () => {
  it('of Nuki is locked, unlocked and unlatched', () => {
    const nuki = fixture('lock/nuki');

    expect(['locked', 'unlocked', 'unlatched', 'uncalibrated'].map((state) => nuki.shows('LockCurrentState', state))).toEqual([1, 0, 0, 3]);
    expect([nuki.sends('LockTargetState', 1), nuki.sends('LockTargetState', 0)]).toEqual(['set nuki lock', 'set nuki unlock']);
    expect(nuki.sends('TargetDoorState', 0)).toBe('set nuki unlatch');
  });

  it('by its genericDeviceType is set with the commands it has', () => {
    const lock = of({ PossibleSets: 'lock:noArg unlock:noArg', Attributes: { genericDeviceType: 'lock' }, Readings: { state: 'LOCK' } });

    expect(lock.shows('LockCurrentState')).toBe(1);
    expect(lock.sends('LockTargetState', 0)).toBe('set test unlock');
    expect(lock.has('TargetDoorState')).toBe(false);
  });

  it('by its genericDeviceType that has only one command is told the state with it', () => {
    const lock = of({ PossibleSets: 'lock', Attributes: { genericDeviceType: 'lock' }, Readings: { state: 'lock locked' } });

    expect(lock.shows('LockCurrentState')).toBe(1);
    expect(lock.sends('LockTargetState', 0)).toBe('set test lock unlocked');
  });

  it.each([
    ['hmccu/hmip-dld-lock', { '1': 1, LOCKED: 1, '2': 0, UNLOCKED: 0, '0': 3 }],
    ['hmccu/hm-keymatic-lock', { false: 1, locked: 1, '0': 1, true: 0, unlocked: 0, '1': 0 }],
  ])('%s is recognised by its role', (id, values) => {
    const lock = fixture(id);

    expect(lock.type).toBe('lock');
    for (const [reading, value] of Object.entries(values)) {
      expect(lock.shows('LockCurrentState', reading), reading).toBe(value);
    }
    expect(lock.sends('LockTargetState', 1)).toMatch(/ lock$/);
    expect(lock.sends('TargetDoorState', 0)).toMatch(/ open$/);
  });

  it('behind a CCU without its commands is set by its datapoint', () => {
    const lock = accessoryOf(
      hmccuDevice({
        Internals: { ccutype: 'HmIP-DLD', ccurole: 'DOOR_LOCK_STATE_TRANSMITTER' },
        Readings: { '1.LOCK_STATE': '2' },
        PossibleSets: 'clear config datapoint',
      }),
    );

    expect([lock.sends('LockTargetState', 1), lock.sends('LockTargetState', 0)]).toEqual([
      'set test datapoint 1.LOCK_TARGET_LEVEL 0',
      'set test datapoint 1.LOCK_TARGET_LEVEL 1',
    ]);
    expect(lock.has('TargetDoorState')).toBe(false);
  });

  it('behind a CCU that can not be set only shows its state', () => {
    const lock = accessoryOf(hmccuDevice({ Internals: { ccurole: 'KEYMATIC' }, Readings: { STATE: 'false' } }));

    expect(lock.shows('LockTargetState')).toBe(1);
    expect(lock.sends('LockTargetState', 0)).toBe('');
  });
});

describe('the mode of a thermostat', () => {
  it('is one of those its command lists', () => {
    const valve = fixture('thermostat/mqtt2-zigbee-trv');

    expect(['off', 'heat', 'auto'].map((mode) => valve.shows('TargetHeatingCoolingState', mode))).toEqual([0, 1, 3]);
    expect([0, 1, 3].map((mode) => valve.sends('TargetHeatingCoolingState', mode))).toEqual([
      'set mqtt2_zigbee_trv mode off',
      'set mqtt2_zigbee_trv mode heat',
      'set mqtt2_zigbee_trv mode auto',
    ]);
    expect(valve.mapping('TargetHeatingCoolingState').valid).toEqual([0, 1, 3]);
    expect(['idle', 'heat'].map((state) => valve.shows('CurrentHeatingCoolingState', state))).toEqual([0, 1]);
  });

  it('of a HomeMatic one is auto or manual', () => {
    const thermostat = fixture('thermostat/cul_hm-rt');

    expect(['auto', 'manual', 'boost'].map((mode) => thermostat.shows('TargetHeatingCoolingState', mode))).toEqual([3, 1, 1]);
    // the device has not confirmed it yet
    expect(thermostat.shows('TargetHeatingCoolingState', 'set_auto')).toBeUndefined();
    expect(thermostat.sends('TargetHeatingCoolingState', 3)).toBe('set cul_hm_rt controlMode auto');
    expect(thermostat.sends('TargetHeatingCoolingState', 1)).toBe('set cul_hm_rt controlMode manual');
    expect(thermostat.mapping('TargetHeatingCoolingState').valid).toEqual([1, 3]);
  });

  it('of a ZWave one is off or heating, and it does not heat while it is off', () => {
    const thermostat = fixture('thermostat/zwave-thermostat');

    expect(['off', 'setTmOff', 'heating', 'manual'].map((mode) => thermostat.shows('TargetHeatingCoolingState', mode))).toEqual([0, 0, 1, 1]);
    expect(['off', 'heating'].map((mode) => thermostat.shows('CurrentHeatingCoolingState', mode))).toEqual([0, 1]);
    expect(thermostat.sends('TargetHeatingCoolingState', 0)).toBe('set zwave_thermostat tmOff');
  });

  it('is left to the homebridgeMapping that names it', () => {
    const thermostat = fixture('thermostat/cul_hm-rt', (s) => {
      s.Attributes.homebridgeMapping = 'TargetHeatingCoolingState=controlMode,values=auto:AUTO;manual:HEAT,cmds=OFF:desired-temp+off;AUTO:controlMode+auto';
    });

    expect(thermostat.mapping('TargetHeatingCoolingState').valid).toEqual([0, 3]);
    expect(thermostat.sends('TargetHeatingCoolingState', 0)).toBe('set cul_hm_rt desired-temp off');
  });

  it('is not offered for a single one', () => {
    const thermostat = of({
      PossibleSets: 'desired-temp mode:heat',
      Attributes: { genericDeviceType: 'thermostat' },
      Readings: { 'desired-temp': '20', mode: 'heat' },
    });

    expect(thermostat.mapping('TargetHeatingCoolingState')).toMatchObject({ readOnly: true });
  });
});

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
