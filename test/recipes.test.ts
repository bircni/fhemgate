// the recipes of docs/mapping.md, with the attributes as they are written there: a recipe that
// stops working fails here, not at the home of somebody who copied it
import type { Characteristic as HapCharacteristic, Service } from '@homebridge/hap-nodejs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { device, fixtureDevice } from './support/devices.ts';
import { characteristicOf, serviceOf, write } from './support/homekit.ts';
import { createWorld, hap } from './support/subject.ts';

const { Characteristic } = hap;

/** the values HomeKit is told for the characteristic, in order */
function told(services: Service[], characteristic: HapCharacteristic): unknown[] {
  const values: unknown[] = [];
  for (const service of services) {
    service.on('characteristic-change', (change) => {
      if (change.characteristic === characteristic && change.reason === hap.ChangeReason.EVENT) {
        values.push(change.newValue);
      }
    });
  }
  return values;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('a doorbell', () => {
  // attr Bell genericDeviceType Doorbell
  // attr Bell homebridgeMapping clear ProgrammableSwitchEvent=state,values=ring:SINGLE_PRESS
  const bell = () =>
    device({
      Internals: { NAME: 'Bell' },
      Readings: { state: 'idle' },
      Attributes: { genericDeviceType: 'Doorbell', homebridgeMapping: 'clear ProgrammableSwitchEvent=state,values=ring:SINGLE_PRESS' },
    });

  it('rings in HomeKit at each ring, and not for any other value', () => {
    const world = createWorld();
    const services = world.accessory(bell()).getServices();
    const pressed = characteristicOf(serviceOf(services, 'Doorbell'), Characteristic.ProgrammableSwitchEvent);
    const rings = told(services, pressed);

    for (const state of ['ring', 'idle', 'ring', 'ring']) {
      world.update('Bell-state', state);
    }

    expect(rings).toEqual([0, 0, 0]);
  });
});

describe('a smoke detector', () => {
  // attr Smoke genericDeviceType SmokeSensor
  // attr Smoke homebridgeMapping clear SmokeDetected=alarm,values=/smoke|alarm|on/:SMOKE_DETECTED;/.*/:SMOKE_NOT_DETECTED
  const detector = () =>
    device({
      Internals: { NAME: 'Smoke' },
      Readings: { alarm: 'off' },
      Attributes: {
        genericDeviceType: 'SmokeSensor',
        homebridgeMapping: 'clear SmokeDetected=alarm,values=/smoke|alarm|on/:SMOKE_DETECTED;/.*/:SMOKE_NOT_DETECTED',
      },
    });

  it('shows smoke while the reading says so', () => {
    const world = createWorld();
    const services = world.accessory(detector()).getServices();
    const smoke = characteristicOf(serviceOf(services, 'SmokeSensor'), Characteristic.SmokeDetected);
    expect(smoke.value).toBe(Characteristic.SmokeDetected.SMOKE_NOT_DETECTED);

    world.update('Smoke-alarm', 'smoke');
    expect(smoke.value).toBe(Characteristic.SmokeDetected.SMOKE_DETECTED);

    world.update('Smoke-alarm', 'off');
    expect(smoke.value).toBe(Characteristic.SmokeDetected.SMOKE_NOT_DETECTED);
  });
});

describe('opening a KeyMatic from a tile of its own', () => {
  // attr Door homebridgeMapping Switch(Open)#On=open,cmdOn=open,default=0,timeout=500
  const keymatic = () =>
    fixtureDevice('lock/hm-sec-key', (d) => {
      d.Attributes.homebridgeMapping = 'Switch(Open)#On=open,cmdOn=open,default=0,timeout=500';
    });

  it('keeps the lock, and adds a switch that opens the door and is off again half a second later', () => {
    const world = createWorld();
    const services = world.accessory(keymatic()).getServices();
    const lock = characteristicOf(serviceOf(services, 'LockMechanism'), Characteristic.LockCurrentState);
    const open = characteristicOf(serviceOf(services, 'Switch', 'Open'), Characteristic.On);
    expect(lock.value).toBe(Characteristic.LockCurrentState.SECURED);
    expect(open.value).toBeFalsy();

    // homekit sets the value it writes itself; the plugin turns it off again
    open.value = true;
    write(open, true);
    expect(world.sent).toEqual(['set hm_sec_key open']);

    vi.advanceTimersByTime(499);
    expect(open.value).toBeTruthy();
    vi.advanceTimersByTime(1);
    expect(open.value).toBeFalsy();
  });
});
