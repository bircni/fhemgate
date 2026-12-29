import * as hap from '@homebridge/hap-nodejs';
import { describe, expect, it, vi } from 'vitest';
import { createLog } from '../../test/support/log.ts';
import type { Jsonlist2Device } from '../devices/types.ts';
import type { PreparedMapping } from '../mapping/types.ts';
import { PluginState } from '../state/pluginState.ts';
import { FhemAccessory, type AccessoryPlatform, type Execute } from './accessory.ts';

const lamp: Jsonlist2Device = {
  Internals: { NAME: 'lamp', TYPE: 'dummy', FUUID: 'f-1' },
  Readings: { state: { Value: 'on' } },
  Attributes: {},
  PossibleSets: 'on off',
  PossibleAttrs: '',
};

function create(device: Jsonlist2Device = lamp, execute: Execute = vi.fn<Execute>()) {
  const log = createLog();
  const connection = { base_url: 'http://fhem' };
  const platform = { log, connection } as unknown as AccessoryPlatform;
  const state = new PluginState(hap);
  return { accessory: new FhemAccessory(platform, device, state, execute), state, log, connection, execute };
}

describe('FhemAccessory', () => {
  it('sends its commands over the connection of its platform', () => {
    const { accessory, execute, log, connection } = create();

    accessory.command(accessory.mappings.On as PreparedMapping, false);

    expect(execute).toHaveBeenCalledWith(log, connection, 'set lamp off', expect.any(Function), undefined);
  });

  it('has no service and no name when its device is not to be published', () => {
    const { accessory } = create({ ...lamp, Attributes: { genericDeviceType: 'ignore' } });

    expect(accessory.service_name).toBeUndefined();
    expect(Object.keys(accessory)).toEqual(['log', 'connection', 'jsFunctions', 'skipped']);
  });

  it('keeps the state of the plugin and the way to fhem to itself', () => {
    const { accessory } = create();

    expect(Object.keys(accessory)).toEqual([
      'log',
      'connection',
      'jsFunctions',
      'service_name',
      'mappings',
      'name',
      'fuuid',
      'alias',
      'siriName',
      'device',
      'type',
      'model',
      'PossibleSets',
      'room',
      'serial',
      'uuid_base',
    ]);
  });

  it('is subscribed with every characteristic once it has its services', () => {
    const { accessory, state } = create();

    const services = accessory.getServices();

    expect(services.map((service) => service.constructor.name)).toEqual(['AccessoryInformation', 'Switch']);
    expect(state.subscriptions.publishedAccessory('lamp')).toBe(accessory);
    expect(accessory.displayName).toBe('f-1');
  });

  it('takes a range of a thermostat that lies above the default range of homekit', () => {
    const boiler: Jsonlist2Device = {
      Internals: { NAME: 'boiler', TYPE: 'dummy', FUUID: 'f-2' },
      Readings: { 'desired-temp': { Value: '55' }, temperature: { Value: '50' } },
      Attributes: {},
      PossibleSets: 'desired-temp:slider,40,1,75',
      PossibleAttrs: '',
    };
    const { accessory } = create(boiler);

    const thermostat = accessory.getServices().find((service) => service.UUID === hap.Service.Thermostat.UUID);
    const target = thermostat?.getCharacteristic(hap.Characteristic.TargetTemperature);

    expect(target?.props).toMatchObject({ minValue: 40, maxValue: 75, minStep: 1 });
    expect(target?.value).toBe(55);
  });

  it('keeps a target temperature the attribute maps on a dummy that lists no set command', () => {
    // a dummy with a readingList and no setList lists no command, and still sets the reading
    const heating: Jsonlist2Device = {
      Internals: { NAME: 'Heating', TYPE: 'dummy', FUUID: 'f-3' },
      Readings: { target: { Value: '21' } },
      Attributes: {
        genericDeviceType: 'thermostat',
        readingList: 'target',
        homebridgeMapping: 'TargetTemperature=target::target,minValue=18,maxValue=25,minStep=0.5 CurrentTemperature=RoomSensor:temperature',
      },
      PossibleSets: '',
      PossibleAttrs: '',
    };
    const { accessory, execute, log, connection } = create(heating);

    expect(accessory.mappings).toHaveProperty('TargetTemperature');
    accessory.command(accessory.mappings.TargetTemperature as PreparedMapping, 22);
    expect(execute).toHaveBeenCalledWith(log, connection, 'set Heating target 22', expect.any(Function), undefined);
  });

  it('takes the target temperature away from a thermostat the attribute maps no command for', () => {
    const heating: Jsonlist2Device = {
      Internals: { NAME: 'Heating', TYPE: 'dummy', FUUID: 'f-4' },
      Readings: { target: { Value: '21' } },
      Attributes: { genericDeviceType: 'thermostat', homebridgeMapping: 'TargetTemperature=target' },
      PossibleSets: '',
      PossibleAttrs: '',
    };
    const { accessory } = create(heating);

    expect(accessory.mappings).not.toHaveProperty('TargetTemperature');
  });

  it('adds a detected custom characteristic once when a mapping calls it by its name', () => {
    const plug: Jsonlist2Device = {
      ...lamp,
      Readings: { state: { Value: 'on' }, power: { Value: '10' } },
      Attributes: { genericDeviceType: 'outlet', homebridgeMapping: 'Power=power,name=Power,format=FLOAT,unit=W' },
    };
    const { accessory } = create(plug);

    const outlet = accessory.getServices().find((service) => service.UUID === hap.Service.Outlet.UUID);
    const power = outlet?.characteristics.filter((characteristic) => characteristic.UUID === 'E863F10D-079E-48FF-8F27-9C2605A29F52');

    expect(power).toHaveLength(1);
    expect(power?.[0]?.props.unit).toBe('W');
  });
});
