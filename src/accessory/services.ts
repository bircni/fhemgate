// builds the HomeKit services of an accessory from its mappings and connects their
// characteristics to fhem
import util from 'node:util';
import type { Characteristic, CharacteristicProps, CharacteristicSetCallback, CharacteristicValue, Service } from '@homebridge/hap-nodejs';
import { isDetected } from '../mapping/origin.ts';
import { reading2homekit } from '../mapping/toHomekit.ts';
import type { CharacteristicClass, HomekitValue, Mapping, PreparedMapping } from '../mapping/types.ts';
import type { PluginState } from '../state/pluginState.ts';
import { ct2rgb, rgb2hsv, xyY2rgb, type Hsv } from '../util/color.ts';
import type { FhemAccessory, NamedService, QueryCallback } from './accessory.ts';
import { acceptableValue } from './acceptable.ts';
import { CustomUUIDs } from './customCharacteristics.ts';
import { addEveCharacteristics, addHistoryService } from './history.ts';

const uuidFormat = /[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}/i;

/** a characteristic that is not one of HomeKit's own is created with only a name and a uuid. its properties are set afterwards. */
export type CustomCharacteristicClass = new (name: string, uuid: string) => Characteristic;

/** the value of a characteristic is set directly where HomeKit is not to be told */
const setQuietly = (characteristic: Characteristic, value: unknown): void => {
  characteristic.value = value as CharacteristicValue;
};

const numericFormats = new Set(['int', 'float', 'uint8', 'uint16', 'uint32', 'uint64']);

/** `; means <name>` for a value that stands for a named HomeKit value, for the log */
function meaning(mapping: Mapping, value: unknown): string {
  if (mapping.homekit2name === undefined) {
    return '';
  }
  return '; means ' + (mapping.homekit2name[value as string] ?? '???');
}

/** the characteristics of the accessory information a mapping can fill */
const informationCharacteristics = new Set(['Manufacturer', 'Model', 'SerialNumber', 'FirmwareRevision']);

/**
 * The text a mapping for the accessory information stands for: what the mapping itself says with
 * `value`, `serial` or `default`, or else the reading it names. Nothing without any of them.
 */
function informationText(entry: Mapping | Mapping[] | undefined): string | undefined {
  const mapping = Array.isArray(entry) ? entry[0] : entry;
  const text = mapping?.value ?? mapping?.serial ?? mapping?.default ?? mapping?.cached;
  return text === undefined || text === '' ? undefined : String(text);
}

/**
 * The services the readings of a sensor have in HomeKit. A device of another kind that also
 * reports one of these, like a thermostat its battery or a thermometer its humidity, shows it in
 * such a service next to its own: HomeKit shows no characteristic its service does not list.
 */
const companionServices: Record<string, string | undefined> = {
  StatusLowBattery: 'Battery',
  BatteryLevel: 'Battery',
  ChargingState: 'Battery',
  CurrentRelativeHumidity: 'HumiditySensor',
  CurrentTemperature: 'TemperatureSensor',
  ContactSensorState: 'ContactSensor',
  CurrentAmbientLightLevel: 'LightSensor',
};

/** whether the service has the characteristic or lists it as one it may have */
function listsCharacteristic(service: Service, characteristic: { UUID: string }): boolean {
  return [...service.characteristics, ...service.optionalCharacteristics].some((each) => each.UUID === characteristic.UUID);
}

/**
 * The services of the accessory: the accessory information, one service for the device, more
 * for mappings that name another service or a subtype, and the history if the device has one.
 *
 * HomeKit tells services of the same type apart by their subtype. A mapping that would need a
 * second service of a type without a subtype of its own is skipped: homebridge refuses such an
 * accessory, and with it every other accessory of the platform.
 */
export function createServices(accessory: FhemAccessory, state: PluginState): Service[] {
  const { Service, Characteristic, Perms } = state.hap;
  // the formats and units of HomeKit by the names a mapping gives them
  const { Formats: formats, Units: units } = state.hap as unknown as Record<'Formats' | 'Units', Record<string, string | undefined>>;
  const cached = state.cache.values;
  const log = accessory.log;
  const single = (name: string) => accessory.mappings[name] as PreparedMapping | undefined;

  const services: Service[] = [];

  log.debug('creating services for ' + accessory.name);

  log.debug('  information service for ' + accessory.name);
  const informationService = new Service.AccessoryInformation();
  services.push(informationService);

  log.debug('    manufacturer, model and serial number characteristics for ' + accessory.name);
  informationService
    .setCharacteristic(Characteristic.Manufacturer, informationText(accessory.mappings.Manufacturer) ?? 'FHEM:' + accessory.type)
    .setCharacteristic(Characteristic.Model, informationText(accessory.mappings.Model) ?? 'FHEM:' + (accessory.model ? accessory.model : '<unknown>'))
    .setCharacteristic(Characteristic.SerialNumber, informationText(accessory.mappings.SerialNumber) ?? (accessory.serial ? accessory.serial : '<unknown>'));

  const firmwareRevision = single('FirmwareRevision');
  if (firmwareRevision && firmwareRevision.cached === undefined) {
    // the characteristic keeps the 0.0.0 it starts with
    // eslint-disable-next-line @typescript-eslint/no-base-to-string -- readings are text
    const reading = String(cached[firmwareRevision.informId as string] ?? '');
    log.warn(accessory.name + ': the firmware reading "' + reading + '" holds no version number. HomeKit is not told a firmware revision.');
  } else if (firmwareRevision) {
    log.debug('    firmware revision characteristic for ' + accessory.name);

    // getCharacteristic only adds what the service knows as optional. the types say it always answers.
    /* eslint-disable @typescript-eslint/no-unnecessary-condition */
    const characteristic =
      informationService.getCharacteristic(Characteristic.FirmwareRevision) || informationService.addCharacteristic(Characteristic.FirmwareRevision);
    /* eslint-enable @typescript-eslint/no-unnecessary-condition */

    accessory.subscribe(firmwareRevision, characteristic);

    // the version that was taken out of the reading when the mappings were prepared
    setQuietly(characteristic, firmwareRevision.cached);

    characteristic.on('get', (callback) => {
      accessory.query(firmwareRevision, callback as QueryCallback);
    });
  }

  const nameCharacteristic = informationService.getCharacteristic(Characteristic.Name);
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- as it was
  if (nameCharacteristic) {
    log.debug('    name (siriName) characteristic for ' + accessory.name);
    nameCharacteristic
      .on('set', (_value, callback) => {
        // a new name from HomeKit is accepted and not written back to fhem
        callback();
      })
      .on('get', (callback) => {
        callback(null, accessory.siriName);
      });
  }

  // HomeKit has no characteristic for whether a device can be reached. the mapping is followed
  // all the same: while it says no, reads of the other characteristics are answered with an error.
  const reachable = single('Reachable');
  if (reachable) {
    log.debug('  ' + accessory.device + ' has reachability [' + reachable.reading + ']');
    accessory.subscribe(reachable);
    reading2homekit(reachable, cached[reachable.informId as string]);
  }

  // a light that is in xy or colour temperature mode reports no hue and saturation. they are
  // worked out here once and then with every event for xy or ct.
  const colormode = single('colormode');
  const xy = single('xy');
  // a ct mapping of the attribute, or the one the detection made
  const ct = single('ct') ?? single('ColorTemperature');
  if (colormode && (xy || ct)) {
    accessory.subscribe(xy);
    accessory.subscribe(colormode);

    let hsv: Hsv | undefined = undefined;
    let device: string | undefined = undefined;
    if (xy && cached[colormode.informId as string] === 'xy') {
      // a light that was never reached has the reading, and nothing in it
      const [x, y] = ((cached[xy.informId as string] as string | undefined) ?? '').split(',');
      if (x && y) {
        hsv = rgb2hsv(xyY2rgb(x, y, 1));
        device = xy.device;
      }
    } else if (ct && cached[colormode.informId as string] === 'ct') {
      hsv = rgb2hsv(ct2rgb(cached[ct.informId as string] as string));
      device = ct.device;
    }

    if (hsv) {
      cached[device + '-h'] = hsv[0];
      cached[device + '-s'] = hsv[1];
      cached[device + '-v'] = hsv[2];
    }
  }

  accessory.displayName = accessory.fuuid;

  let controlService = accessory.createDeviceService(accessory.service_name);
  services.push(controlService);

  // the service and the characteristic type of the last mapping that was looked at stay for the
  // mappings that follow: a mapping without a service of its own lands on the service of the
  // mapping before it.
  let service_name = controlService.service_name as string;
  // the history belongs to no service and can stand anywhere: its kind follows from the main service
  const main_service_name = service_name;

  // the detected characteristics of one companion service go there together, where the service
  // has no place for one of them: a battery level takes the low battery state along, which a
  // Battery service has to have, and HomeKit shows the battery of the accessory in one place.
  const needsCompanion = (service: Service, companion: string): boolean =>
    Object.entries(accessory.mappings).some(([key, entry]) => {
      const mapping = (Array.isArray(entry) ? entry[0] : entry) as PreparedMapping | undefined;
      return (
        companionServices[key] === companion &&
        mapping !== undefined &&
        isDetected(mapping) &&
        // the class of the characteristic, or the characteristic itself once it has a service
        mapping.characteristic !== undefined &&
        !listsCharacteristic(service, mapping.characteristic)
      );
    });

  const seen: Record<string, boolean | undefined> = {};
  const services_hash: Record<string, NamedService | undefined> = {};

  for (let characteristic_type in accessory.mappings) {
    const entry = accessory.mappings[characteristic_type];
    const mappings = (Array.isArray(entry) ? entry : [entry]) as PreparedMapping[];

    if (characteristic_type === 'Reachable') {
      continue;
    }

    // these are shown at the accessory information, which has them already. a mapping that
    // names a service for one of them, as `<service>#Model`, is none of these.
    if (informationCharacteristics.has(characteristic_type)) {
      continue;
    }

    if (service_name === 'ContactSensor' && characteristic_type === 'CurrentDoorState' && accessory.mappings.history && accessory.mappings.ContactSensorState) {
      // the detection finds both for a contact. only somebody who asked for both needs to know
      const given = (Array.isArray(entry) ? entry : [entry]).some((mapping) => mapping && !isDetected(mapping));
      const text = accessory.name + ': skipping CurrentDoorState characteristic as ContactSensor is also given and history is enabled';
      if (given) {
        log.error(text);
      } else {
        log.debug(text);
      }
      continue;
    }

    for (const each of mappings) {
      if (each._isInformation) {
        continue;
      }

      if (Object.keys(services_hash).length === 0) {
        controlService.subtype = each.subtype;
        services_hash[service_name + '#' + each.subtype] = controlService;
      }

      if (characteristic_type === 'history') {
        addHistoryService(accessory, state, services, each, main_service_name);
        continue;
      }

      const parts = characteristic_type.split('#');
      if (parts[1]) {
        service_name = parts[0] as string;
        characteristic_type = parts[1];

        //handle <service>(<subtype>)#<characteristic>
        const match = service_name.match(/(.+)\((.+)\)$/);
        if (match?.[2] !== undefined) {
          service_name = match[1] as string;
          each.subtype = match[2];
          if (!each.name) {
            each.name = service_name + '(' + each.subtype + ')#' + characteristic_type;
          }
        }
      } else if (each.subtype) {
        if (!each.name) {
          each.name = characteristic_type + '(' + each.subtype + ')';
        }
      }

      // the service of the mapping: the one it names, or the one of the mapping before it. the
      // Home app shows no characteristic that service does not list, so a detected one that a
      // sensor service has, like the humidity of a thermometer, goes to such a service of its own.
      // a mapping the homebridgeMapping attribute gives, or one that names its service, stays.
      let mapping_service_name = service_name;
      let target = services_hash[service_name + '#' + each.subtype] ?? accessory.createDeviceService(service_name, each.subtype);
      const characteristicClass = typeof each.characteristic === 'function' ? each.characteristic : undefined;
      const companion = companionServices[characteristic_type];
      if (companion !== undefined && characteristicClass && isDetected(each) && !parts[1] && needsCompanion(target, companion)) {
        log.debug(
          '    ' + characteristic_type + ' goes to a ' + companion + ' service of ' + accessory.name + ', as ' + target.service_name + ' has no place for it',
        );
        mapping_service_name = companion;
        target = services_hash[companion + '#' + each.subtype] ?? accessory.createDeviceService(companion, each.subtype);
      }

      // a custom characteristic is seen by its uuid, which it is added with below, so its name
      // and its uuid do not add two characteristics with the same uuid
      const custom = each.characteristic ? undefined : (CustomUUIDs as Record<string, string | undefined>)[characteristic_type];
      if (seen[mapping_service_name + '#' + (custom ?? characteristic_type)]) {
        if (each.subtype === undefined) {
          log.error(accessory.name + ': ' + characteristic_type + ' characteristic already defined for service ' + accessory.name + ' and no subtype given');
          continue;
        }
      }

      if (services_hash[mapping_service_name + '#' + each.subtype] === undefined) {
        const created = target;
        if (services.some((existing) => existing.UUID === created.UUID && (!created.subtype || existing.subtype === created.subtype))) {
          log.error(
            accessory.name +
              ': ' +
              (each.characteristic_type ?? characteristic_type) +
              ' needs another ' +
              mapping_service_name +
              ' service ' +
              (created.subtype ? 'with the subtype ' + created.subtype + ', which another one has' : 'without a subtype') +
              '. give it a subtype of its own. the mapping is skipped.',
          );
          continue;
        }

        services.push(created);
        services_hash[mapping_service_name + '#' + each.subtype] = created;
      }
      // the service of a companion is not the one the mappings after this one land on
      if (mapping_service_name === service_name) {
        controlService = target;
      }

      if (each.subtype !== undefined) {
        target.subtype = each.subtype;
        if (mapping_service_name !== 'InputSource') {
          target.getCharacteristic(Characteristic.Name).setValue(each.subtype);
        }
      }

      if (characteristic_type === 'linkedTo') {
        const service = services_hash[each.reading + '#undefined'];
        if (!service) {
          log.error(accessory.name + ': no ' + each.reading + ' service to link to');
        } else if (each.reading === service_name) {
          log.error(accessory.name + ": can't link " + each.reading + ' service to itself');
        } else {
          service.addLinkedService(controlService);
          log.debug('    linked to ' + service.service_name);
        }

        continue;
      }

      if (!each.characteristic && each.name === undefined) {
        continue;
      }

      let characteristic: Characteristic;
      if (!each.characteristic) {
        if (!each.name) {
          each.name = characteristic_type;
        }
        if (custom) {
          characteristic_type = custom;
        }
        if (!characteristic_type.match(uuidFormat)) {
          log.error(accessory.name + ': ' + (each.name ? each.name : each.characteristic_type) + ' invalid uuid format: ' + characteristic_type);
          continue;
        }
        characteristic = new (Characteristic as unknown as CustomCharacteristicClass)(each.name, characteristic_type);
        target.addCharacteristic(characteristic);
        each.name = 'Custom ' + each.name;
      } else {
        // getCharacteristic adds what the service does not list as well, and HAP-NodeJS warns
        // about that with a stack trace for every accessory at every start. such a characteristic
        // was asked for, by the user or on purpose by the detection, like the push button that
        // opens a HM-SEC-KEY: it is added without the warning.
        const named = characteristicClass ?? (each.characteristic as CharacteristicClass);
        characteristic = listsCharacteristic(target, named) ? target.getCharacteristic(named) : target.addCharacteristic(named);
      }

      seen[mapping_service_name + '#' + characteristic_type] = true;

      log.debug('    ' + (each.name ? each.name : each.characteristic_type) + ' characteristic for ' + each.device + ':' + each.reading);

      accessory.subscribe(each, characteristic);

      if (each.cached !== undefined) {
        setQuietly(characteristic, each.cached);
        // eslint-disable-next-line @typescript-eslint/no-base-to-string -- logged as it comes
        log.debug('      initial value is: ' + String(characteristic.value) + ' (' + typeof characteristic.value + meaning(each, each.cached) + ')');
      } else if (each.default !== undefined) {
        setQuietly(characteristic, each.default);
        // eslint-disable-next-line @typescript-eslint/no-base-to-string -- logged as it comes
        log.debug('      no initial value; default is: ' + String(characteristic.value) + ' (' + typeof characteristic.value + ')');
      } else {
        log.debug('      no default');
      }

      if (each.format !== undefined) {
        characteristic.setProps({ format: formats[each.format] });
      }
      if (each.unit !== undefined) {
        const unit = units[each.unit];
        characteristic.setProps({ unit: unit ? unit : each.unit });
      }
      // only a number has a range, steps and a list of valid values. the conversion gives an
      // inverted on/off value the limits 0 and 1, which are no properties of a boolean.
      // they go to hap in one call, as hap checks the range after each call: a lower limit
      // above the default upper one would be refused if the upper one came second.
      if (numericFormats.has(characteristic.props.format)) {
        const props: Partial<CharacteristicProps> = {};
        if (each.minValue !== undefined) {
          props.minValue = each.minValue;
        }
        if (each.maxValue !== undefined) {
          props.maxValue = each.maxValue;
        }
        if (each.minStep !== undefined) {
          props.minStep = each.minStep;
        }
        if (each.valid !== undefined) {
          props.validValues = each.valid as number[];
        }
        if (Object.keys(props).length) {
          characteristic.setProps(props);
        }
      }

      // the value the characteristic starts with has to fit what was just said about it
      const initial = acceptableValue(characteristic, characteristic.value);
      if (initial !== undefined && initial !== characteristic.value) {
        // eslint-disable-next-line @typescript-eslint/no-base-to-string -- logged as it comes
        log.debug('      initial value ' + String(characteristic.value) + ' is not accepted by HomeKit, using ' + String(initial));
        setQuietly(characteristic, initial);
      }

      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- a characteristic created from a uuid has no properties yet
      if (characteristic_type.match(uuidFormat) || !characteristic.props?.perms?.length) {
        // HomeKit may write what the mapping has a command for, in any of the ways to give one
        const writable = !each.readOnly && (each.cmd !== undefined || each.cmdOn !== undefined || each.cmdOff !== undefined || each.cmds !== undefined);
        if (writable) {
          characteristic.setProps({ perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.NOTIFY] });
        } else {
          characteristic.setProps({ perms: [Perms.PAIRED_READ, Perms.NOTIFY] });
        }
      } else if (each.readOnly && characteristic.props.perms.includes(Perms.PAIRED_WRITE)) {
        // a characteristic of hap comes writable: HomeKit would keep a value nothing is sent for
        characteristic.setProps({ perms: characteristic.props.perms.filter((perm) => perm !== Perms.PAIRED_WRITE) });
      }

      log.debug('      props: ' + util.inspect(characteristic.props));

      characteristic
        // only HomeKit writes through this handler: values from fhem are published with updateValue
        .on('set', (value: CharacteristicValue, callback: CharacteristicSetCallback) => {
          if (!accessory.isReachable()) {
            callback(state.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
            return;
          }

          if (each.delay) {
            accessory.delayed(each, value, each.delay);
          } else {
            accessory.command(each, value);
          }

          const fallback = each.default;
          if (each.timeout && fallback !== undefined) {
            // a push button: HomeKit is shown the default again, and fhem is not told
            setTimeout(() => {
              characteristic.updateValue(fallback);
            }, each.timeout);
          }
          callback();
        })
        .on('get', (callback) => {
          if (!accessory.isReachable()) {
            (callback as QueryCallback)(state.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
          } else if (single('Reachable')?.cached === false) {
            (callback as QueryCallback)('unreachable');
          } else {
            accessory.query(each, (error, value) => {
              if (error !== undefined) {
                (callback as QueryCallback)(error);
              } else {
                // a value HomeKit would reject is answered with the one the characteristic has
                (callback as QueryCallback)(undefined, acceptableValue(characteristic, value) ?? (characteristic.value as HomekitValue));
              }
            });
          }
        });
    }
  }

  if (accessory.historyService != null) {
    addEveCharacteristics(accessory, state, services, controlService, seen);
  }

  return services;
}
