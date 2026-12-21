// which service a characteristic ends up in. HomeKit shows no characteristic on a service that
// does not list it, and HAP-NodeJS warns about every such one with a stack trace.
import type { Service } from '@homebridge/hap-nodejs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { device, hmccuDevice } from './support/devices.ts';
import { serviceOf } from './support/homekit.ts';
import { createWorld, hap } from './support/subject.ts';

const { Characteristic } = hap;

/** the services of the device and the warnings HAP-NodeJS raised for them */
function build(options: Parameters<typeof device>[0]) {
  const warnings: string[] = [];
  const spy = vi.spyOn(hap.Service.prototype as unknown as { emitCharacteristicWarningEvent(...args: unknown[]): void }, 'emitCharacteristicWarningEvent');
  spy.mockImplementation(function (this: Service, _characteristic: unknown, _type: unknown, message: unknown) {
    if (String(message).includes('not in required or optional characteristic section')) {
      warnings.push(this.constructor.name);
    }
  });
  const services = createWorld().accessory(device(options)).getServices();
  return { services, warnings };
}

const names = (service: Service) => service.characteristics.map((characteristic) => characteristic.displayName);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a detected characteristic the service has no place for', () => {
  it('goes to a HumiditySensor next to the TemperatureSensor', () => {
    const { services, warnings } = build({ Internals: { NAME: 'weather' }, Readings: { temperature: '21.5', humidity: '40' } });

    expect(names(serviceOf(services, 'TemperatureSensor'))).not.toContain('Current Relative Humidity');
    expect(names(serviceOf(services, 'HumiditySensor'))).toContain('Current Relative Humidity');
    expect(warnings).toEqual([]);
  });

  it('goes to a Battery service next to a Thermostat', () => {
    const { services, warnings } = build({
      Internals: { NAME: 'rt', TYPE: 'CUL_HM' },
      Attributes: { model: 'HM-CC-RT-DN', subType: 'thermostat' },
      Readings: { 'desired-temp': '21', 'measured-temp': '20', battery: 'ok' },
      PossibleSets: 'desired-temp',
    });

    expect(names(serviceOf(services, 'Thermostat'))).not.toContain('Status Low Battery');
    expect(names(serviceOf(services, 'Battery'))).toContain('Status Low Battery');
    expect(warnings).toEqual([]);
  });

  it('takes the low battery state along with a battery level, which the Battery service needs', () => {
    const { services } = build({ Internals: { NAME: 'lux' }, Readings: { luminance: '300', battery: '80' } });

    expect(names(serviceOf(services, 'LightSensor'))).not.toContain('Status Low Battery');
    expect(names(serviceOf(services, 'Battery'))).toEqual(['Name', 'Status Low Battery', 'Battery Level']);
  });

  it('goes to a ContactSensor next to the Window of a window contact', () => {
    const { services, warnings } = build({
      Internals: { NAME: 'window', TYPE: 'CUL_HM' },
      Attributes: { subType: 'threeStateSensor', genericDeviceType: 'window' },
      Readings: { contact: 'closed', state: 'closed', battery: 'ok' },
    });

    expect(names(serviceOf(services, 'Window'))).not.toContain('Contact Sensor State');
    expect(serviceOf(services, 'ContactSensor').getCharacteristic(Characteristic.ContactSensorState).value).toBe(
      Characteristic.ContactSensorState.CONTACT_DETECTED,
    );
    expect(warnings).toEqual([]);
  });

  it('that no other service has either stays where it is, without a warning', () => {
    // the push button that opens the door of a HM-SEC-KEY
    const { services, warnings } = build({
      Internals: { NAME: 'door', TYPE: 'CUL_HM', DEF: '123456' },
      Attributes: { model: 'HM-SEC-KEY' },
      Readings: { lock: 'locked', state: 'locked' },
      PossibleSets: 'lock unlock open',
    });

    expect(names(serviceOf(services, 'LockMechanism'))).toContain('Target Door State');
    expect(warnings).toEqual([]);
  });
});

it('stays where the homebridgeMapping attribute puts it', () => {
  const { services, warnings } = build({
    Internals: { NAME: 'weather' },
    Attributes: { homebridgeMapping: 'CurrentRelativeHumidity=humidity' },
    Readings: { temperature: '21.5', humidity: '40' },
  });

  expect(names(serviceOf(services, 'TemperatureSensor'))).toContain('Current Relative Humidity');
  expect(services.map((service) => service.constructor.name)).not.toContain('HumiditySensor');
  expect(warnings).toEqual([]);
});

describe('a HMCCU blind actor', () => {
  const blind = (level2: string) =>
    createWorld()
      .accessory(
        hmccuDevice({
          Internals: {
            NAME: 'rollo',
            TYPE: 'HMCCUDEV',
            DEF: '000ABC00000011 sd=9.LEVEL cd=10.LEVEL',
            ccutype: 'HmIP-DRBLI4',
            ccurole: 'BLIND_VIRTUAL_RECEIVER',
          },
          Readings: { '9.LEVEL': '1', '10.LEVEL': '1', '9.LEVEL_2': level2, '10.LEVEL_2': level2, '9.LEVEL_2_STATUS': level2 === '' ? 'UNKNOWN' : 'NORMAL' },
          PossibleSets: 'datapoint config pct up down stop',
        }),
      )
      .getServices();

  it('without slats, whose LEVEL_2 is empty, has no tilt that HomeKit would wait for fhem to answer', () => {
    expect(names(serviceOf(blind(''), 'WindowCovering'))).not.toContain('Current Horizontal Tilt Angle');
  });

  it('with slats has their tilt', () => {
    expect(names(serviceOf(blind('0.5'), 'WindowCovering'))).toContain('Current Horizontal Tilt Angle');
  });
});
