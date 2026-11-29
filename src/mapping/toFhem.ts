// turns a value HomeKit wrote to a characteristic into the fhem command to send
import type { Logging } from 'homebridge';
import { looselyEqual } from '../util/loose.ts';
import type { Mappings, PreparedMapping } from './types.ts';

/** what the command depends on besides the mapping */
export interface CommandSource {
  /** the name of the accessory, for the log */
  name?: string;
  /** the type of the fhem device */
  type?: string;
  /** the name of the fhem device */
  device?: string;
  mappings: Mappings;
  log: Logging;
  /** the commands that are waiting to be sent */
  delayed_timers?: Record<string, unknown>;
}

// see the note in toHomekit.ts: the value changes its type on the way and the parameters of a
// mapping may be text where numbers are expected. the arithmetic is kept as it was.
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access,
   @typescript-eslint/no-unsafe-call,
   @typescript-eslint/restrict-plus-operands */

/**
 * The fhem command for a value of the characteristic of the mapping, or undefined if nothing is
 * to be sent. Instead of a mapping a name can be given: `identify`, `xhue` and `xsat` for what
 * the plugin itself knows how to do, or the name of a set command of the device, which the value
 * is appended to.
 */
export function commandFor(source: CommandSource, target: PreparedMapping | string, valueFromHomekit?: unknown): string | undefined {
  const mapping = target as PreparedMapping;
  let value: any = valueFromHomekit;

  let c: any = target;
  if (typeof target === 'object') {
    c = target.cmd;
  }

  if (mapping.readOnly) {
    source.log.info(source.name + ' NOT sending command ' + c + ' with value ' + value + ' for readOnly characteristic');
    return undefined;
  }

  if (typeof target !== 'object') {
    source.log.info(source.name + ' sending command ' + c + ' with value ' + value);
  }

  let command: string;
  if (c === 'identify') {
    if (source.type === 'HUEDevice') {
      command = 'set ' + source.device + ' alert select';
    } else {
      command = 'set ' + source.device + ' toggle; sleep 1; set ' + source.device + ' toggle';
    }
  } else if (c === 'xhue') {
    const hue = source.mappings.Hue as any;
    value = Math.round((value * hue.max) / hue.maxValue);
    command = 'set ' + hue.device + ' hue ' + value;
  } else if (c === 'xsat') {
    const saturation = source.mappings.Saturation as any;
    value = (value / 100) * saturation.max;
    command = 'set ' + saturation.device + ' sat ' + value;
  } else if (typeof target === 'string') {
    // any other name is a set command of the device
    command = 'set ' + source.device + ' ' + target + (value === undefined ? '' : ' ' + value);
  } else {
    if (mapping.characteristic_type === 'On' && value) {
      // a delayed command that is waiting, like a new brightness, switches the device on itself
      if (source.delayed_timers && Object.keys(source.delayed_timers).length) {
        mapping.log.info(source.name + ': skipping set cmd for ' + mapping.characteristic_type + ' with value ' + value);
        return undefined;
      }
    }

    mapping.log.info(source.name + ': executing set cmd for ' + mapping.characteristic_type + ' with value ' + value);

    if (typeof mapping.homekit2reading === 'function') {
      try {
        value = mapping.homekit2reading(value as never);
      } catch (err) {
        mapping.log.error(mapping.informId + ' homekit2reading: ' + err);
        return undefined;
      }
      if (value === undefined) {
        mapping.log.info('  converted value is unchanged ');
        return undefined;
      }

      mapping.log.info('  value converted to ' + value);
    } else {
      if (typeof value === 'boolean' && mapping.invert) {
        // on and off swap, as they do for the reading
        mapping.log.debug('  value: ' + value + ' inverted to ' + !value);
        value = !value;
      } else if (typeof value === 'number') {
        let mapped = value;
        if (mapping.invert && mapping.minValue !== undefined && mapping.maxValue !== undefined) {
          mapped = mapping.maxValue - value + mapping.minValue;
        } else if (mapping.invert && mapping.maxValue !== undefined) {
          mapped = mapping.maxValue - value;
        } else if (mapping.invert) {
          mapped = 100 - value;
        }

        if (value !== mapped) {
          mapping.log.debug('  value: ' + value + ' inverted to ' + mapped);
          value = mapped;
        }

        if (mapping.factor) {
          // without the noise of binary fractions: 0.3 / 0.1 is 2.9999999999999996, and fhem is sent 3
          mapped = parseFloat((mapped / mapping.factor).toPrecision(12));
          mapping.log.debug('  value: ' + value + ' mapped to ' + mapped);
          value = mapped;
        }

        if (mapping.max !== undefined && mapping.maxValue != null) {
          const scaled = ((value as number) * mapping.max) / mapping.maxValue;
          // a reading of 0..1 for 0..100 in homekit keeps its fraction: 30 is sent as 0.3, not 0
          value = mapping.max >= mapping.maxValue ? Math.round(scaled) : parseFloat(scaled.toPrecision(12));
        }
      }
    }

    let cmd: string | undefined = mapping.cmd ? mapping.cmd + ' ' + value : undefined;

    if (mapping.cmdOn !== undefined && looselyEqual(value, 1)) {
      cmd = mapping.cmdOn;
    } else if (mapping.cmdOff !== undefined && looselyEqual(value, 0)) {
      cmd = mapping.cmdOff;
    } else if (typeof mapping.homekit2cmd === 'object' && mapping.homekit2cmd[value] !== undefined) {
      cmd = mapping.homekit2cmd[value] as string;
    } else if (typeof mapping.homekit2cmd_re === 'object') {
      for (const entry of mapping.homekit2cmd_re) {
        if (value.toString().match(entry.re)) {
          cmd = entry.to;
          break;
        }
      }
    }

    if (cmd === undefined) {
      // without a cmd, a value none of cmdOn, cmdOff and cmds knows has no command
      mapping.log.info('  value ' + value + ' not handled, nothing is sent');
      return undefined;
    }

    command = 'set ' + mapping.device + ' ' + cmd;
  }

  if (mapping.cmdSuffix !== undefined) {
    command += ' ' + mapping.cmdSuffix;
  } else if (mapping.commandSuffix !== undefined) {
    command += ' ' + mapping.commandSuffix;
  }

  return command;
}
