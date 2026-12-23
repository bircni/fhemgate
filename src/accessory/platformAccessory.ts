// the accessories homebridge keeps for the platform from one start to the next
import type { Characteristic, CharacteristicValue, Service } from '@homebridge/hap-nodejs';
import type { HAP, PlatformAccessory } from 'homebridge';

/** what the platform keeps at an accessory, which homebridge stores with it */
export interface AccessoryContext {
  /** the name of the device in fhem */
  device?: string;
  /** the FUUID of the device */
  fuuid?: string;
  /** the fhem of the entry the device was published from, its place in the configuration */
  server?: number;
  /** the platform name the uuid was made with */
  uuidPrefix?: string;
}

/** the service fakegato-history publishes the Eve history with */
const EVE_HISTORY = 'E863F007-079E-48FF-8F27-9C2605A29F52';

/** whether HomeKit is told of another value. for a button that would be a press. */
const isTold = ({ UUID, props, value }: Characteristic, hap: HAP): boolean =>
  value !== null && props.perms.includes(hap.Perms.NOTIFY) && UUID !== hap.Characteristic.ProgrammableSwitchEvent.UUID;

const sameService = (a: Service, b: Service): boolean => a.getServiceId() === b.getServiceId();

/**
 * Puts the services that were built for a device on its accessory, in place of what the
 * accessory had. A service or characteristic the accessory had takes over its id, which HomeKit
 * knows it by, so that HomeKit is not told of a new one and its events reach HomeKit at once. A
 * service the device no longer has is removed.
 *
 * HomeKit is told of the values that differ. They changed while the plugin did not hear of it, as
 * fhem was away, and the characteristics have them already: a later event of the same value is no
 * change to them.
 */
export function applyServices(accessory: PlatformAccessory, services: Service[], hap: HAP): void {
  const before = [...accessory.services];
  const changed: Characteristic[] = [];

  for (const service of services) {
    const old = before.find((each) => sameService(each, service));
    if (old === service) {
      continue;
    }

    if (old !== undefined) {
      service.iid = old.iid;
      for (const characteristic of service.characteristics) {
        const known = old.characteristics.find((each: Characteristic) => each.UUID === characteristic.UUID);
        characteristic.iid = known?.iid ?? null;
        if (known !== undefined && isTold(characteristic, hap) && characteristic.value !== known.value) {
          changed.push(characteristic);
        }
      }
      accessory.removeService(old);
    }
    accessory.addService(service);
  }

  for (const old of before) {
    if (!services.some((service) => sameService(service, old))) {
      accessory.removeService(old);
    }
  }

  for (const characteristic of changed) {
    characteristic.sendEventNotification(characteristic.value as CharacteristicValue);
  }
}

/**
 * Makes HomeKit be told that the device does not respond, for every characteristic of an
 * accessory homebridge restored from its cache, or one whose device fhem did not make an
 * accessory of this time. That holds until the device is built again from what fhem lists.
 * homebridge would answer with the value it kept, which may be wrong by now, and what HomeKit
 * writes would get lost.
 */
export function answerNotResponding(accessory: PlatformAccessory, hap: HAP): void {
  const fail = (): never => {
    throw new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  };

  for (const service of accessory.services) {
    // the history of Eve is kept for the device and taken over as it is when the device is built again
    if (service.UUID === hap.Service.AccessoryInformation.UUID || service.UUID === EVE_HISTORY) {
      continue;
    }
    for (const characteristic of service.characteristics) {
      if (characteristic.UUID === hap.Characteristic.Name.UUID) {
        continue;
      }
      // what an accessory built before attached, which no longer hears from fhem
      characteristic.removeAllListeners('get');
      characteristic.removeAllListeners('set');
      characteristic.onGet(fail);
      characteristic.onSet(fail);
    }
  }
}
