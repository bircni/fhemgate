// reads the homebridgeMapping attribute of a device into the mappings of its accessory
import type { Logging } from 'homebridge';
import { CustomUUIDs } from '../accessory/customCharacteristics.ts';
import { markGiven } from './origin.ts';
import type { Mapping, Mappings } from './types.ts';

// entries of the accessory, not of a service, which never get the service named last
const accessoryEntries = new Set(['AccessoryCategory', 'Manufacturer', 'Model', 'SerialNumber', 'FirmwareRevision', 'history']);

// the custom characteristics a mapping can call by name. the detection keeps them by their uuid,
// so the name is read as the uuid and a mapping of the user changes the detected one instead of
// adding a second characteristic with the same uuid. Volume is a characteristic of HomeKit too,
// which the name stands for.
const customNames: Record<string, string | undefined> = Object.fromEntries(Object.entries(CustomUUIDs).filter(([name]) => name !== 'Volume'));

/** the characteristic of an entry with a custom name replaced by its uuid */
function byUuid(characteristic: string): string {
  const parts = characteristic.split('#');
  const name = parts[1] ?? characteristic;
  const uuid = Object.hasOwn(customNames, name) ? customNames[name] : undefined;
  if (uuid === undefined) {
    return characteristic;
  }
  return parts[1] !== undefined ? parts[0] + '#' + uuid : uuid;
}

// the parameters whose value may hold a `=`: text, as base64 has it, and code. anywhere else a
// second one is a `,` that was forgotten, which is worth a word in the log
const freeText = new Set(['default', 'value', 'reading2homekit', 'homekit2reading']);

/** the name of a parameter and its value, or only one of them */
function parameterParts(param: string): string[] {
  const at = param.indexOf('=');
  const name = param.slice(0, at);
  return at > 0 && freeText.has(name) ? [name, param.slice(at + 1)] : param.split('=');
}

/** the part of an accessory the attribute is read into */
export interface MappingTarget {
  mappings: Mappings;
  log: Logging;
  category?: number;
}

/**
 * Changes the mappings of the target as the attribute says.
 *
 * The attribute is either a JSON object, which replaces all mappings, or a list of entries
 * separated by blanks or line breaks:
 *
 *     [<service>[(<subtype>)]#]<characteristic>=<parameter>,<parameter>,...
 *
 * where a parameter is `<name>=<value>`, `invert`, the name of another characteristic whose
 * mapping is copied, `clear`, or `[<cmd>:][<device>:]<reading>`.
 *
 * @param categories the accessory categories of HomeKit by name, for the AccessoryCategory
 *   entry. The enumeration of HAP-NodeJS also holds the names by number, which are no categories.
 */
export function parseHomebridgeMapping(
  target: MappingTarget,
  homebridgeMapping: string | undefined,
  categories?: Record<string, number | string | undefined>,
): void {
  if (!homebridgeMapping) {
    return;
  }

  target.log.debug('homebridgeMapping: ' + homebridgeMapping);

  // an object, on one line or on many
  if (/^\s*\{[\s\S]*\}\s*$/.test(homebridgeMapping)) {
    try {
      target.mappings = JSON.parse(homebridgeMapping) as Mappings;
    } catch (err) {
      target.log.error('  fromHomebridgeMapping JSON.parse: ' + String(err));
    }
    return;
  }

  const seen: Record<string, boolean> = {};
  let service: string | undefined = undefined;
  for (const entry of homebridgeMapping.split(/ |\n/)) {
    if (!entry) {
      continue;
    }
    if (entry.startsWith('#')) {
      continue;
    }

    if (entry === 'clear') {
      target.mappings = {};
      continue;
    }

    const match = /(^.*?)(:|=)(.*)/.exec(entry);
    if (!match?.[3]) {
      target.log.error('  wrong syntax: ' + entry);
      continue;
    }

    let characteristic = match[1] as string;
    const params = match[3];

    const parts = characteristic.split('#');
    if (parts[1]) {
      service = parts[0];
    } else if (service !== undefined && !accessoryEntries.has(characteristic)) {
      characteristic = service + '#' + characteristic;
    }
    characteristic = byUuid(characteristic);

    let mapping: Mapping;
    const existing = target.mappings[characteristic];
    if (!seen[characteristic] && existing !== undefined) {
      // a list of mappings is changed as if it was a single one. the attribute names it, so it is the user's now.
      mapping = existing as Mapping;
      markGiven(mapping);
    } else {
      mapping = {};
      if (existing) {
        // anything without a length is a single mapping and becomes the first of a list
        const list = (existing as { length?: unknown }).length == null ? [existing as Mapping] : (existing as Mapping[]);
        target.mappings[characteristic] = list;
        list.push(mapping);
      } else {
        target.mappings[characteristic] = mapping;
      }
    }
    seen[characteristic] = true;

    for (const param of params.split(',')) {
      if (param === 'clear') {
        mapping = {};
        delete target.mappings[characteristic];
        continue;
      } else if (characteristic === 'AccessoryCategory') {
        delete target.mappings[characteristic];
        const category = categories?.[param];
        if (typeof category !== 'number') {
          target.log.error('unknown category: ' + param);
        } else {
          target.category = category;
          target.log.info('using category: ' + String(target.category) + ' (' + param + ')');
        }
        continue;
      } else if (!target.mappings[characteristic]) {
        target.mappings[characteristic] = mapping;
      }

      const p = parameterParts(param);
      if (p.length === 2) {
        const [name, value] = p as [string, string];
        if (name === 'values' || name === 'valid' || name === 'cmds') {
          mapping[name] = value.split(';');
          // the values of the user take the place of the conversion the plugin detected, which
          // would otherwise be used instead of them. one the user names here is still a name.
          if (name === 'values' && typeof mapping.reading2homekit === 'function') {
            delete mapping.reading2homekit;
          }
        } else if (name === 'delay') {
          const delay = parseInt(value);
          mapping.delay = isNaN(delay) ? true : delay;
        } else if (name === 'minValue' || name === 'maxValue' || name === 'minStep' || name === 'min' || name === 'max' || name === 'default') {
          // only text that is a number as a whole becomes one, so 1Live or 00ff00 is kept as it is
          const number = Number(value);
          (mapping as Record<string, unknown>)[name] = value.trim() !== '' && Number.isFinite(number) ? number : value;
        } else {
          mapping[name] = value.replace(/\+/g, ' ');
        }
      } else if (p.length === 1) {
        if (param === 'invert') {
          // the one parameter that needs no value
          mapping.invert = true;
          continue;
        }

        let other = target.mappings[param];
        if (other === undefined) {
          other = target.mappings[String(service) + '#' + param];
        }
        if (other !== undefined) {
          mapping = Object.assign({}, other) as Mapping;
          target.mappings[characteristic] = mapping;
        } else {
          const q = param.split(':');

          const reading = q[q.length - 1];
          const device = q.length > 1 ? q[q.length - 2] : undefined;
          const cmd = q.length > 2 ? q[q.length - 3] : undefined;

          if (reading) {
            mapping.reading = reading;
          }

          if (device) {
            mapping.device = device;
          }

          if (cmd) {
            mapping.cmd = cmd;
          }
        }
      } else {
        target.log.error('  wrong syntax: ' + param);
      }
    }
  }
}
