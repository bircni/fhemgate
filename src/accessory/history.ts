// the history Eve shows, kept by the fakegato-history package
import util from 'node:util';
import type { Characteristic, CharacteristicValue, Service } from '@homebridge/hap-nodejs';
import type { HomekitValue, Mapping, PreparedMapping } from '../mapping/types.ts';
import type { PluginState } from '../state/pluginState.ts';
import type { SubscribedAccessory } from '../state/subscriptions.ts';
import { toFloat } from '../util/loose.ts';
import type { FhemAccessory, NamedService } from './accessory.ts';
import { CustomUUIDs, EveUUIDs } from './customCharacteristics.ts';
import type { CustomCharacteristicClass } from './services.ts';

/** what Eve keeps besides the entries, for contact and motion sensors */
export interface ExtraPersistedData {
  TimesOpened?: number;
  LastActivation?: number;
  OpenDuration?: number;
  ClosedDuration?: number;
  reset?: number;
}

/** the history service of fakegato-history, as far as the plugin uses it */
export interface HistoryService extends Service {
  isHistoryLoaded(): boolean;
  getExtraPersistedData(): ExtraPersistedData;
  setExtraPersistedData(data: ExtraPersistedData): void;
  addEntry(entry: object): void;
  /** seconds since the epoch of the first entry, undefined for an empty history */
  getInitialTime(): number | undefined;
  save(): void;

  /** kept by the plugin at the service: the extra data as last loaded */
  extra_persist: ExtraPersistedData;
  /** kept by the plugin at the service: the type the history was created with */
  history_type?: string;
}

/** the class fakegato-history exports for a homebridge */
export type HistoryServiceClass = new (type: string, accessory: unknown, options: { size: number | string; storage: string }) => HistoryService;

const cachedOf = (mapping: Mapping | Mapping[] | undefined): HomekitValue | undefined => (mapping as Mapping | undefined)?.cached;

/**
 * The values each type of history has a place for. fakegato-history writes an entry of these
 * types with all of its values, and one that is missing is written as 0. a type that is not
 * listed, like custom, takes what it is given.
 */
const historyFields: Record<string, string[] | undefined> = {
  door: ['status'],
  motion: ['status'],
  switch: ['status'],
  thermo: ['currentTemp', 'setTemp', 'valvePosition'],
  weather: ['temp', 'humidity', 'pressure'],
  room: ['temp', 'humidity', 'ppm'],
  room2: ['temp', 'humidity'],
  energy: ['power'],
};

/**
 * Whether the new value of a contact or motion sensor is the state it had before. A reading can
 * change and still mean the same state, like a window handle that goes from tilted to open, and
 * the history counts and records only the changes of the state.
 */
export function keepsState(mapping: PreparedMapping, before: HomekitValue | undefined, value: HomekitValue): boolean {
  if (before === undefined) {
    return false;
  }
  if (mapping.characteristic_type === 'ContactSensorState') {
    return before === value;
  }
  if (mapping.characteristic_type === 'MotionDetected') {
    return Boolean(before) === Boolean(value);
  }
  return false;
}

/** adds the new value of a characteristic to the history of its accessory, if it is one the history has a place for */
export function recordHistory(
  accessory: SubscribedAccessory,
  historyService: HistoryService,
  mapping: PreparedMapping,
  value: HomekitValue,
  state: PluginState,
): void {
  // a device with several channels has one history, which is that of the first
  const channels = accessory.mappings[mapping.characteristic_type as string];
  if (Array.isArray(channels) && channels[0] !== mapping) {
    return;
  }

  // only a door or motion history has extra data. one of another type, like the weather of a
  // thermometer that also has a contact, has none, and keeps the empty one it was created with.
  const loaded = historyService.isHistoryLoaded() ? (historyService.getExtraPersistedData() as ExtraPersistedData | undefined) : undefined;
  if (loaded !== undefined) {
    historyService.extra_persist = loaded;
  }
  const type = historyService.history_type;

  if (mapping.name === 'Custom TimesOpened') {
    historyService.extra_persist.TimesOpened = value as number;
  } else if (mapping.name === 'Custom LastActivation') {
    historyService.extra_persist.LastActivation = value as number;
  } else {
    let entry: Record<string, unknown> | undefined = { time: mapping.last_update };
    if (mapping.characteristic_type === 'ContactSensorState') {
      entry.status = value;
      if (value === state.hap.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED && historyService.extra_persist.TimesOpened !== undefined) {
        const timesOpened = historyService.extra_persist.TimesOpened + 1;
        historyService.extra_persist.TimesOpened = timesOpened;
        state.update(mapping.device + '-EVE-TimesOpened', timesOpened);
      }
    } else if (mapping.characteristic_type === 'MotionDetected') {
      entry.status = value ? 1 : 0;
    } else if (
      type === 'thermo' &&
      (mapping.characteristic_type === 'CurrentTemperature' ||
        mapping.characteristic_type === 'TargetTemperature' ||
        mapping.characteristic_type === CustomUUIDs.Actuation)
    ) {
      // a thermostat records current and target temperature and the valve together, and needs
      // both temperatures for that. a missing one would be written as 0 degrees.
      const current = cachedOf(accessory.mappings.CurrentTemperature);
      const target = cachedOf(accessory.mappings.TargetTemperature);
      const valve = cachedOf(accessory.mappings[CustomUUIDs.Actuation]);
      if (current === undefined || target === undefined) {
        entry = undefined;
      } else {
        entry.setTemp = target;
        entry.currentTemp = current;
        entry.valvePosition = valve ?? 0;
      }
    } else if (mapping.characteristic_type === 'CurrentTemperature') {
      entry.temp = value;
    } else if (mapping.characteristic_type === 'CurrentRelativeHumidity') {
      entry.humidity = value;
    } else if (mapping.characteristic_type === 'AirQuality') {
      // the value is the level of the air quality. the history takes the concentration it was
      // judged from, which is the reading itself.
      const ppm = toFloat(state.cache.values[mapping.informId as string]);
      if (isNaN(ppm)) {
        entry = undefined;
      } else {
        entry.ppm = ppm;
      }
    } else if (mapping.characteristic_type === CustomUUIDs.AirPressure) {
      entry.pressure = value;
    } else if (mapping.characteristic_type === CustomUUIDs.Power) {
      entry.power = value;
    } else {
      entry = undefined;
    }

    // an entry with nothing the history has a place for would be written as zeros. a door or
    // motion history only records its own sensor, not the state of another one.
    const fields = type === undefined ? undefined : historyFields[type];
    if (entry !== undefined && fields !== undefined) {
      const kept: Record<string, unknown> = { time: entry.time };
      for (const field of fields) {
        if (field in entry) {
          kept[field] = entry[field];
        }
      }
      const own =
        (type !== 'door' || mapping.characteristic_type === 'ContactSensorState') && (type !== 'motion' || mapping.characteristic_type === 'MotionDetected');
      entry = own && Object.keys(kept).length > 1 ? kept : undefined;
    }

    if (entry !== undefined) {
      mapping.log.debug('      adding history entry ' + util.inspect(entry));
      historyService.addEntry(entry);
    }
  }
}

/** the kind of history fakegato-history keeps for a service */
function historyTypeOf(service_name: string): string | undefined {
  switch (service_name) {
    case 'AirQualitySensor':
      return 'room';
    case 'TemperatureSensor':
      return 'weather';
    case 'Thermostat':
      return 'thermo';
    case 'ContactSensor':
      return 'door';
    case 'MotionSensor':
      return 'motion';
    default:
      return undefined;
  }
}

/**
 * Creates the history service for a `history` mapping and adds it to the services.
 * The mapping can carry the type of the history and its size in entries.
 */
export function addHistoryService(accessory: FhemAccessory, state: PluginState, services: Service[], mapping: PreparedMapping, service_name: string): void {
  const { Characteristic, Formats, Perms } = state.hap;
  const log = accessory.log;

  if (!state.historyServiceClass) {
    log.error(accessory.name + ': fakegato-history not installed');
    return;
  }
  if (accessory.historyService) {
    log.error(accessory.name + ': FakeGatoHistory already created for' + service_name);
    return;
  }

  const type = mapping.type ? mapping.type : historyTypeOf(service_name);
  if (!type) {
    log.error(accessory.name + ': history: no type known for ' + service_name);
    return;
  }

  // the file of the history is named after the FUUID, see services.ts. devices without one share
  // a file, and get a history service each.
  const ofDevice = accessory.fuuid === undefined ? undefined : state.histories.get(accessory.fuuid);
  const kept = ofDevice?.get(type);
  if (kept) {
    log.debug('  FakeGatoHistory service for ' + service_name + ' as it was');
    accessory.historyService = kept;
    services.push(kept);
    return;
  }

  log.debug('  FakeGatoHistory service with type ' + type + ' for ' + service_name);
  let historyService: HistoryService;
  try {
    historyService = new state.historyServiceClass(type, accessory, { size: mapping.size ? mapping.size : 1024, storage: 'fs' });
  } catch (e) {
    // an old fakegato-history, made for homebridge 1, throws here on homebridge 2. the history is
    // lost, the accessory is not.
    log.error(accessory.name + ': fakegato-history failed to create the history, the accessory goes without it: ' + String(e));
    return;
  }
  historyService.history_type = type;
  if (accessory.fuuid !== undefined) {
    state.histories.set(accessory.fuuid, (ofDevice ?? new Map<string, HistoryService>()).set(type, historyService));
  }
  accessory.historyService = historyService;
  services.push(historyService);

  historyService.extra_persist = {};
  let hasExtra = false;
  if (service_name === 'ContactSensor') {
    historyService.extra_persist = { TimesOpened: 0, LastActivation: 0, OpenDuration: 0, ClosedDuration: 0, reset: 0 };
    historyService.setExtraPersistedData(historyService.extra_persist);
    hasExtra = true;
  } else if (service_name === 'MotionSensor') {
    historyService.extra_persist = { LastActivation: 0, reset: 0 };
    historyService.setExtraPersistedData(historyService.extra_persist);
    hasExtra = true;
  }

  if (hasExtra) {
    // the history is read from disk in the background. looks every 10 milliseconds until it is there.
    const checkIfLoaded = (): void => {
      if (historyService.isHistoryLoaded()) {
        const extra_persist = historyService.getExtraPersistedData() as ExtraPersistedData | undefined;
        if (extra_persist !== undefined) {
          historyService.extra_persist = extra_persist;
          log.debug(accessory.name + ': FakeGatoHistory extra persisted data loaded');
          if (historyService.extra_persist.TimesOpened !== undefined) {
            state.update(mapping.device + '-EVE-TimesOpened', historyService.extra_persist.TimesOpened);
          }
        } else {
          log.debug(accessory.name + ': FakeGatoHistory extra persisted data is empty');
        }
      } else {
        setTimeout(checkIfLoaded, 10);
      }
    };

    checkIfLoaded();
  }

  if (service_name === 'ContactSensor') {
    log.debug('    FakeGatoHistory reset');
    const characteristic = new (Characteristic as unknown as CustomCharacteristicClass)('Reset', EveUUIDs.Reset);
    historyService.addCharacteristic(characteristic);
    characteristic.setProps({ format: Formats.UINT32 });
    characteristic.setProps({ perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE] });
    log.debug('      props: ' + util.inspect(characteristic.props));
    characteristic
      .on('set', (value, callback) => {
        // eslint-disable-next-line @typescript-eslint/no-base-to-string -- logged as it comes
        log('set reset: ' + String(value));
        historyService.extra_persist.reset = value as number;
        state.update(mapping.device + '-EVE-TimesOpened', 0);
        callback();
      })
      .on('get', (callback) => {
        let value = historyService.extra_persist.reset;
        if (value === undefined) {
          value = 0;
        }
        log.debug('get reset: ' + value);
        callback(null, value);
      });
  }
}

/** the mapping of a characteristic, the first one if it has several */
const firstOf = (mapping: Mapping | Mapping[] | undefined): PreparedMapping | undefined =>
  (Array.isArray(mapping) ? mapping[0] : mapping) as PreparedMapping | undefined;

/**
 * Adds the characteristics Eve reads the counters of a contact or motion sensor from. They are
 * added to the service that has the contact or motion characteristic and read from its mapping.
 *
 * @param fallbackService the service to use when the sensor mapping got no characteristic
 */
export function addEveCharacteristics(
  accessory: FhemAccessory,
  state: PluginState,
  services: Service[],
  fallbackService: NamedService,
  seen: Record<string, boolean | undefined>,
): void {
  const mapping = firstOf(accessory.mappings.ContactSensorState) ?? firstOf(accessory.mappings.MotionDetected);
  if (!mapping) {
    return;
  }

  const { Formats, Perms } = state.hap;
  const Custom = state.hap.Characteristic as unknown as CustomCharacteristicClass;
  const log = accessory.log;
  const from = mapping.device + ':' + mapping.reading;
  const controlService =
    (services as NamedService[]).find((service) => service.characteristics.includes(mapping.characteristic as Characteristic)) ?? fallbackService;
  const service_name = controlService.service_name as string;

  const answerZero =
    (name: string) =>
    (callback: (error: null, value: CharacteristicValue) => void): void => {
      const value = 0;
      log.debug('query Custom ' + name + ' for ' + from + ': ' + value);
      callback(null, value);
    };

  let characteristic: Characteristic;
  if (accessory.mappings.ContactSensorState) {
    log.debug('    Custom TimesOpened characteristic ' + from);
    characteristic = new Custom('TimesOpened', EveUUIDs.TimesOpened);
    const timesOpened = { name: 'Custom TimesOpened', characteristic: characteristic, informId: mapping.device + '-EVE-TimesOpened', log: mapping.log };
    accessory.mappings[EveUUIDs.TimesOpened] = timesOpened;
    accessory.subscribe(timesOpened, characteristic);
    controlService.addCharacteristic(characteristic);
    characteristic.setProps({ format: Formats.UINT32 });
    characteristic.setProps({ perms: [Perms.PAIRED_READ, Perms.NOTIFY] });
    characteristic.on('get', (callback) => {
      const historyService = accessory.historyService;
      if (!historyService) {
        log.error(accessory.name + ': Custom TimesOpened characteristic requires FakeGatoHistory');
        callback('no historyService' as unknown as Error);
        return;
      }

      const value = historyService.extra_persist.TimesOpened ?? 0;
      log.debug('query Custom TimesOpened for ' + from + ': ' + value);
      callback(null, value);
    });
  }

  if ((accessory.mappings.ContactSensorState || accessory.mappings.MotionDetected) && !seen[service_name + '#' + EveUUIDs.LastActivation]) {
    seen[service_name + '#' + EveUUIDs.LastActivation] = true;
    log.debug('    Custom LastActivation characteristic ' + from);
    characteristic = new Custom('LastActivation', EveUUIDs.LastActivation);
    accessory.mappings[EveUUIDs.LastActivation] = { characteristic: characteristic };
    controlService.addCharacteristic(characteristic);
    characteristic.setProps({ format: Formats.UINT32 });
    characteristic.setProps({ perms: [Perms.PAIRED_READ] });
    log.debug('      props: ' + util.inspect(characteristic.props));
    characteristic.on('get', (callback) => {
      const historyService = accessory.historyService;
      if (historyService === undefined) {
        log.error(accessory.name + ': Custom LastActivation characteristic requires FakeGatoHistory');
        callback('error' as unknown as Error);
        return;
      }
      if (mapping.last_update === undefined) {
        log.error(accessory.name + ': Custom LastActivation characteristic: last update unknown ');
        callback('error' as unknown as Error);
        return;
      }

      // an empty history is started with the current state. one that is still being read from disk
      // only seems empty.
      if (historyService.isHistoryLoaded() && historyService.getInitialTime() === undefined) {
        const entry = { time: mapping.last_update, status: mapping.cached };
        mapping.log.debug('      adding history entry ' + util.inspect(entry));
        historyService.addEntry(entry);
      }

      // the history may only know its start once the entry was written. until then the
      // last change is its start.
      const initialTime = historyService.getInitialTime();
      const time = initialTime === undefined ? 0 : mapping.last_update - initialTime;

      log.debug('query Custom LastActivation for ' + from + ': ' + time);
      callback(null, time);
    });
  }

  if (accessory.mappings.ContactSensorState) {
    log.debug('    Custom OpenDuration characteristic ' + from);
    characteristic = new Custom('OpenDuration', EveUUIDs.OpenDuration);
    controlService.addCharacteristic(characteristic);
    characteristic.setProps({ format: Formats.UINT32 });
    characteristic.setProps({ perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.NOTIFY] });
    characteristic.on('get', answerZero('OpenDuration'));

    log.debug('    Custom ClosedDuration characteristic ' + from);
    characteristic = new Custom('ClosedDuration', EveUUIDs.ClosedDuration);
    controlService.addCharacteristic(characteristic);
    characteristic.setProps({ format: Formats.UINT32 });
    characteristic.setProps({ perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.NOTIFY] });
    characteristic.on('get', answerZero('ClosedDuration'));
  }
}
