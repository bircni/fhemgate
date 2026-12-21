// the reading2homekit and homekit2reading parameters of a mapping can name a function from the
// jsFunctions file of the platform, or carry the body of a function between braces.
//
// a body between braces is code from an attribute of a fhem device that runs inside homebridge:
// whoever may set attributes in fhem may run code here. so it is refused unless the platform
// option allowInlineFunctions is true.
import util from 'node:util';
import type { Logging } from 'homebridge';
import type { Converter, Mapping } from './types.ts';

type UserFunction = (mapping: Mapping, value: unknown) => unknown;

/**
 * Replaces the text of a converter parameter of the mapping with the function it stands for.
 * The function gets the mapping and the value to convert.
 *
 * A mapping whose homekit2reading is refused becomes read only: the value of HomeKit would go to
 * the device unconverted, and could move a blind the wrong way.
 *
 * @param allowInline whether the body of a function between braces is accepted. A mapping that
 *   carries one is left without the converter otherwise.
 */
export function resolveConverter(
  mapping: Mapping,
  parameter: 'reading2homekit' | 'homekit2reading',
  jsFunctions: unknown,
  log: Logging,
  allowInline: boolean,
): void {
  const given = mapping[parameter];
  if (given === undefined || typeof given === 'function') {
    return;
  }

  // [\s\S] rather than a dot, so that a body over several lines of the json form is a body too
  if (/^\{[\s\S]*\}$/.test(given)) {
    if (!allowInline) {
      log.error((mapping.informId ?? '') + ' ' + parameter + ': JavaScript in a mapping is refused unless allowInlineFunctions is true for this platform');
      if (parameter === 'homekit2reading') {
        mapping.readOnly = true;
        log.error('  HomeKit can not change it, as the device would be sent the value unconverted.');
      }
    } else {
      try {
        // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the configuration allows code in mappings
        mapping[parameter] = new Function('mapping', 'orig', given).bind(null, mapping) as Converter;
      } catch (err) {
        log.error('  ' + parameter + ': ' + String(err));
      }
    }
  } else if (typeof jsFunctions === 'object') {
    const named = (jsFunctions as Record<string, unknown>)[given];
    if (typeof named === 'function') {
      mapping[parameter] = (named as UserFunction).bind(null, mapping);
    } else {
      log.error('  ' + parameter + ': no function named ' + given + ' in ' + util.inspect(jsFunctions));
    }
  }

  if (mapping[parameter] !== undefined && typeof mapping[parameter] !== 'function') {
    log.error('  ' + parameter + ' disabled.');
    delete mapping[parameter];
  }
}
