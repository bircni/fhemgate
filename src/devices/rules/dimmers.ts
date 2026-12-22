// lights that can be dimmed, recognised by the set command they dim with
import type { Mapping, PreparedMapping } from '../../mapping/types.ts';
import type { Rule } from '../detect.ts';
import { isMappedByUser } from '../inspect.ts';
import { switchedServices } from './switches.ts';

/** ZWave: `set dim <0-99>`, the state reads `dim <value>` */
export const zwaveDimmer: Rule = ({ s, target }) => {
  if (!s.PossibleSets.match(/(^| )dim:slider,0,1,99/)) {
    return false;
  }

  if (!target.service_name) {
    target.service_name = 'light';
  }
  target.mappings.On = { reading: 'state', valueOff: '/^(off|(dim )?0)$/', cmdOn: 'on', cmdOff: 'off' };
  const brightness: Mapping = { reading: 'state', cmd: 'dim', delay: true };
  target.mappings.Brightness = brightness;

  brightness.reading2homekit = zwaveBrightness.bind(null, brightness);
  brightness.homekit2reading = percent2zwaveDim;
  return true;
};

/** `on` (a level of 0xff, or right after `set on`) keeps the last brightness, or is full brightness without one */
function zwaveBrightness(mapping: Mapping, orig: string): number {
  const match = orig.match(/dim (\d+)/);
  if (match) {
    return parseInt(match[1] as string);
  }

  if (orig === 'on') {
    const cached = (mapping as PreparedMapping).cached;
    return typeof cached === 'number' && cached > 0 ? cached : 100;
  }

  return 0;
}

/** the slider ends at 99: the full brightness of homekit is sent as 99, not as 100 that the device does not take */
function percent2zwaveDim(orig: unknown): unknown {
  return typeof orig === 'number' ? Math.min(orig, 99) : orig;
}

/** HUEDevice: `set bri <0-254>` exists, brightness is set with `set pct` */
export const hueBrightness: Rule = ({ s, target }) => {
  if (!s.PossibleSets.match(/(^| )bri(:[^\b\s]*(,(\d+))+)?\b/)) {
    return false;
  }

  if (!target.service_name) {
    target.service_name = 'light';
  }
  target.log.debug('detected HUEDevice');
  target.mappings.On = { reading: 'onoff', valueOff: '0', cmdOn: 'on', cmdOff: 'off' };
  //FIXME: max & maxValue are not set. they would work in both directions. but we use pct for the set cmd. not bri!
  const brightness: Mapping = { reading: 'bri', cmd: 'pct', delay: true };
  target.mappings.Brightness = brightness;

  brightness.reading2homekit = hueBri2percent.bind(null, brightness);
  return true;
};

function hueBri2percent(_mapping: Mapping, orig: string): number {
  return Math.round(Number(orig) / 2.54);
}

/** HomeMatic: `set pct <0-100>` */
export const homematicDimmer: Rule = ({ s, target, isHMCCU }) => {
  if (isHMCCU || !s.PossibleSets.match(/(^| )pct\b/)) {
    return false;
  }

  if (!target.service_name) {
    target.service_name = 'light';
  }
  target.mappings.On = { reading: 'pct', valueOff: '0', cmdOn: 'on', cmdOff: 'off' };
  target.mappings.Brightness = { reading: 'pct', cmd: 'pct', delay: true };
  return true;
};

/** EnOcean: `set dim` with a slider from 0, and the level in a reading `dim`. it is switched by its state. */
export const enoceanDimmer: Rule = ({ s, target }) => {
  const match = s.PossibleSets.match(/(^| )dim:slider,0,\d+,(\d+)/);
  if (s.Internals.TYPE !== 'EnOcean' || !match || !s.Readings.dim) {
    return false;
  }

  if (!target.service_name) {
    target.service_name = 'light';
  }
  target.mappings.Brightness = { reading: 'dim', cmd: 'dim', max: parseInt(match[2] as string), maxValue: 100, delay: true };
  return true;
};

/**
 * MQTT, as the templates for zigbee2mqtt make a light: `set brightness` up to the 254 or 255 its
 * widget ends at. It runs after the rule for rgb: the brightness is a value of its own here, and
 * no part of the colour. The templates can also bring a homebridgeMapping for it, which is kept.
 */
export const mqttBrightness: Rule = ({ s, target }) => {
  const match = s.PossibleSets.match(/(^| )brightness:(colorpicker,BRI|slider),\d+,\d+,(\d+)/);
  if (!match || !s.Internals.TYPE.startsWith('MQTT') || !s.Readings.brightness || isMappedByUser(s, 'Brightness')) {
    return false;
  }
  if (target.service_name !== undefined && !switchedServices.has(target.service_name)) {
    return false;
  }

  target.service_name ??= 'light';
  target.mappings.Brightness = { reading: 'brightness', cmd: 'brightness', max: parseInt(match[3] as string), maxValue: 100, delay: true };
  return true;
};

/** FS20: sixteen steps, `set dim06%` to `set dim100%` */
export const fs20Dimmer: Rule = ({ s, target }) => {
  if (!s.PossibleSets.match(/(^| )dim\d+%/)) {
    return false;
  }

  if (!target.service_name) {
    target.service_name = 'light';
  }
  target.mappings.On = { reading: 'state', valueOff: 'off', cmdOn: 'on', cmdOff: 'off' };
  const brightness: Mapping = { reading: 'state', cmd: ' ', delay: true };
  target.mappings.Brightness = brightness;

  brightness.reading2homekit = fs20State2percent.bind(null, brightness);
  brightness.homekit2reading = percent2fs20Step.bind(null, brightness);
  return true;
};

function fs20State2percent(_mapping: Mapping, orig: string): number {
  if (orig.toLowerCase() === 'off') {
    return 0;
  }
  const match = orig.match(/dim(\d+)%?/);
  if (match) {
    return parseInt(match[1] as string);
  }

  return 100;
}

const fs20Steps = [
  'dim06%',
  'dim12%',
  'dim18%',
  'dim25%',
  'dim31%',
  'dim37%',
  'dim43%',
  'dim50%',
  'dim56%',
  'dim62%',
  'dim68%',
  'dim75%',
  'dim81%',
  'dim87%',
  'dim93%',
  'dim100%',
];

/** the step that is nearest to the brightness: the steps are 6.25 % apart, the first one is 6.25 %. `off` for no brightness. */
function percent2fs20Step(_mapping: Mapping, orig: number): string | undefined {
  if (orig <= 0) {
    return 'off';
  }

  const step = Math.min(Math.max(Math.round(orig / 6.25), 1), fs20Steps.length);
  return fs20Steps[step - 1];
}

/** the FS20 dimmer model that is only switched */
export const fs20di: Rule = ({ s, target }) => {
  if (s.Attributes.model !== 'fs20di') {
    return false;
  }

  if (!target.service_name) {
    target.service_name = 'light';
  }
  return true;
};
