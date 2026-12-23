// the services built for a device take the place of those its accessory had. homebridge runs a real
// bridge, of which only the server that sends the notifications to HomeKit is played here.
import * as hap from '@homebridge/hap-nodejs';
import { expect, it } from 'vitest';
import { PlatformAccessory } from '../node_modules/homebridge/dist/platformAccessory.js';
import { applyServices } from '../src/accessory/platformAccessory.ts';

const { ContactSensorState, On, OutletInUse, ProgrammableSwitchEvent } = hap.Characteristic;

/** an accessory on a published bridge with the services, and what HomeKit is told of it from then on */
function published(services: hap.Service[]) {
  const accessory = new PlatformAccessory('device', hap.uuid.generate('device'));
  applyServices(accessory, services, hap);

  const bridge = new hap.Bridge('bridge', hap.uuid.generate('bridge'));
  // eslint-disable-next-line no-underscore-dangle -- the name homebridge gave it
  const bridged = accessory._associatedHAPAccessory;
  bridge.addBridgedAccessory(bridged);
  // the ids homebridge gives out when it publishes the bridge
  bridged.aid = 2;
  let iid = 1;
  for (const service of accessory.services) {
    service.iid = iid++;
    for (const characteristic of service.characteristics) {
      characteristic.iid = iid++;
    }
  }

  const told: [name: string | undefined, value: unknown][] = [];
  const server = {
    sendEventNotifications: (_aid: number, id: number, value: unknown) => {
      const characteristics = accessory.services.flatMap((service) => service.characteristics);
      told.push([characteristics.find((characteristic) => characteristic.iid === id)?.displayName, value]);
    },
  };
  Object.assign(bridge, { _server: server, enqueueConfigurationUpdate: () => undefined });
  return { accessory, told };
}

function outlet(on: boolean, inUse = true): hap.Service {
  const service = new hap.Service.Outlet('device');
  service.getCharacteristic(On).updateValue(on);
  service.getCharacteristic(OutletInUse).updateValue(inUse);
  return service;
}

it('tells HomeKit of the values that differ, once, and of no others', () => {
  const { accessory, told } = published([outlet(true)]);

  const built = outlet(false);
  applyServices(accessory, [built], hap);
  expect(told).toEqual([['On', 0]]);

  // the event of the change, which arrives after the list that had it already
  built.getCharacteristic(On).updateValue(false);
  expect(told).toHaveLength(1);
  built.getCharacteristic(On).updateValue(true);
  expect(told).toEqual([
    ['On', 0],
    ['On', 1],
  ]);
});

it('tells HomeKit of a contact that was opened meanwhile', () => {
  const contact = (state: number) => {
    const service = new hap.Service.ContactSensor('device');
    service.getCharacteristic(ContactSensorState).updateValue(state);
    return service;
  };
  const { accessory, told } = published([contact(ContactSensorState.CONTACT_DETECTED)]);

  applyServices(accessory, [contact(ContactSensorState.CONTACT_NOT_DETECTED)], hap);

  expect(told).toEqual([['Contact Sensor State', 1]]);
});

it('presses no button', () => {
  const button = (event: number) => {
    const service = new hap.Service.StatelessProgrammableSwitch('device');
    service.getCharacteristic(ProgrammableSwitchEvent).updateValue(event);
    return service;
  };
  const { accessory, told } = published([button(ProgrammableSwitchEvent.SINGLE_PRESS)]);

  applyServices(accessory, [button(ProgrammableSwitchEvent.LONG_PRESS)], hap);

  expect(told).toEqual([]);
});
