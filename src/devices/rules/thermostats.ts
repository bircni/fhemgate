// thermostats, recognised by the command the desired temperature is set with
import { CustomUUIDs } from '../../accessory/customCharacteristics.ts';
import type { Mapping, Mappings } from '../../mapping/types.ts';
import type { Rule } from '../detect.ts';
import { hasSet, isMappedByUser, setValues } from '../inspect.ts';
import type { Jsonlist2Device } from '../types.ts';

/** the opening of the valve in percent, shown with the characteristic Eve knows */
const actuation = (reading: string): Mapping => ({
  reading: reading,
  name: 'Actuation',
  format: 'UINT8',
  unit: 'PERCENTAGE',
  maxValue: 100,
  minValue: 0,
  minStep: 1,
});

/**
 * the range of the target temperature from the widget of its set command, as the regular
 * expressions below match it: the whole widget in the second group, its values in the third.
 * a slider is `slider,<min>,<step>,<max>` and selectnumbers `selectnumbers,<min>,<step>,<max>,...`,
 * a knob names them as `min:<min>,max:<max>,step:<step>`, anything else is a list of all values.
 * a list may hold words, like `off` and `on` at its ends, and only its numbers give the range.
 * its step is the smallest gap between them, so the order of the list does not matter.
 */
function temperatureRange(targetTemperature: Mapping, match: RegExpMatchArray): void {
  if (!match[3]) {
    return;
  }

  const widget = match[2] as string;
  const values = match[3].split(',');
  if (/slider|selectnumbers/.test(widget)) {
    targetTemperature.minValue = parseFloat(values[0] as string);
    targetTemperature.maxValue = parseFloat(values[2] as string);
    targetTemperature.minStep = parseFloat(values[1] as string);
    return;
  }

  if (/knob/.test(widget)) {
    const option = (name: string) => {
      const value = widget.match(new RegExp(`[:,]${name}:(-?\\d+(\\.\\d+)?)`));
      return value ? parseFloat(value[1] as string) : undefined;
    };
    const [minValue, maxValue, minStep] = [option('min'), option('max'), option('step')];
    if (minValue !== undefined) {
      targetTemperature.minValue = minValue;
    }
    if (maxValue !== undefined) {
      targetTemperature.maxValue = maxValue;
    }
    if (minStep !== undefined && minStep > 0) {
      targetTemperature.minStep = minStep;
    }
    return;
  }

  const numbers = values
    .filter((value) => /^-?\d+(\.\d+)?$/.test(value))
    .map((value) => parseFloat(value))
    .sort((a, b) => a - b);
  if (numbers.length) {
    targetTemperature.minValue = numbers[0] as number;
    targetTemperature.maxValue = numbers[numbers.length - 1] as number;
  }
  // rounded, so 20.1 - 20.0 gives 0.1 and not 0.10000000000000142
  const gaps = numbers.slice(1).map((value, index) => Math.round((value - (numbers[index] as number)) * 1e6) / 1e6);
  const minStep = Math.min(...gaps.filter((gap) => gap > 0));
  if (Number.isFinite(minStep)) {
    targetTemperature.minStep = minStep;
  }
}

/** genericDeviceType or subType thermostat. the mappings come from the rules below. */
export const thermostatByType: Rule = ({ s, target, genericType }) => {
  if (genericType !== 'thermostat' && s.Attributes.subType !== 'thermostat') {
    return false;
  }

  if (!target.service_name) {
    target.service_name = 'thermostat';
  }
  return true;
};

/** HomeMatic and Comet DECT: `set desired-temp` */
export const desiredTemp: Rule = ({ s, target, isHMCCU }) => {
  const match = isHMCCU ? null : s.PossibleSets.match(/(^| )desired-temp(:[^\d]*([^$ ]*))?/);
  if (!match) {
    return false;
  }

  if (!target.service_name) {
    target.service_name = 'thermostat';
  }
  const targetTemperature: Mapping = { reading: 'desired-temp', cmd: 'desired-temp', delay: true };
  target.mappings.TargetTemperature = targetTemperature;
  if (s.Readings['desired-temp'] === undefined) {
    //Comet DECT
    targetTemperature.reading = 'temperature';
  }

  if (s.Readings.actuator) {
    target.mappings[CustomUUIDs.Actuation] = actuation('actuator');
  } else if (s.Readings.ValvePosition) {
    target.mappings[CustomUUIDs.Actuation] = actuation('ValvePosition');
  }

  temperatureRange(targetTemperature, match);

  if (s.PossibleSets.match(/(^| )mode($| )/)) {
    target.mappings.TargetHeatingCoolingState = {
      reading: 'mode',
      values: ['/^auto/:AUTO', '/^holiday_short/:OFF', '/.*/:HEAT'],
      cmds: ['OFF:mode holiday_short', 'HEAT:mode manual', 'COOL:mode manual', 'AUTO:mode auto'],
      // these thermostats heat. cooling is not offered, and still understood if it is asked for.
      valid: ['OFF', 'HEAT', 'AUTO'],
    };
  }
  return true;
};

/** MAX: `set desiredTemperature` */
export const maxDesiredTemperature: Rule = ({ s, target, isHMCCU }) => {
  const match = isHMCCU ? null : s.PossibleSets.match(/(^| )desiredTemperature(:[^\d]*([^$ ]*))?/);
  if (!match) {
    return false;
  }

  if (!target.service_name) {
    target.service_name = 'thermostat';
  }
  const targetTemperature: Mapping = { reading: 'desiredTemperature', cmd: 'desiredTemperature', delay: true };
  target.mappings.TargetTemperature = targetTemperature;

  if (s.Readings.valveposition) {
    target.mappings[CustomUUIDs.Actuation] = actuation('valveposition');
  }

  temperatureRange(targetTemperature, match);

  // `mode manual` keeps the temperature. it is no part of the commands the module lists. a boost and a
  // temperature that is set until some time are left by hand, and heat.
  if (s.Internals.TYPE === 'MAX' && s.Readings.mode && !isMappedByUser(s, 'TargetHeatingCoolingState')) {
    target.mappings.TargetHeatingCoolingState = {
      reading: 'mode',
      values: ['auto:AUTO', '/.*/:HEAT'],
      cmds: ['HEAT:mode manual', 'AUTO:desiredTemperature auto'],
    };
  }
  return true;
};

/**
 * The thermostats of deCONZ: a reading `heatsetpoint`. The command for it is there once the
 * attribute configList has one, as the module only knows how to read these sensors.
 */
export const deconzSetpoint: Rule = ({ s, target }) => {
  const match = s.PossibleSets.match(/(^| )heatsetpoint(:[^\d]*([^$ ]*))?/);
  if (s.Internals.TYPE !== 'HUEDevice' || !match || !s.Readings.heatsetpoint) {
    return false;
  }

  target.service_name ??= 'thermostat';
  const targetTemperature: Mapping = { reading: 'heatsetpoint', cmd: 'heatsetpoint', delay: true, minValue: 5, maxValue: 30, minStep: 0.5 };
  target.mappings.TargetTemperature = targetTemperature;
  temperatureRange(targetTemperature, match);

  if (s.Readings.valve) {
    target.mappings[CustomUUIDs.Actuation] = actuation('valve');
  }
  return true;
};

/** PID20: `set desired` */
export const pid20Desired: Rule = ({ s, target, isHMCCU }) => {
  if (isHMCCU || !s.PossibleSets.match(/(^| )desired(:|\s|$)/)) {
    return false;
  }

  if (!target.service_name) {
    target.service_name = 'thermostat';
  }
  target.mappings.TargetTemperature = { reading: 'desired', cmd: 'desired', delay: true };

  if (s.Readings.actuation) {
    target.mappings[CustomUUIDs.Actuation] = actuation('actuation');
  }

  if (s.Readings.measured) {
    target.mappings.CurrentTemperature = { reading: 'measured' };
  }
  return true;
};

/** the words for the modes HomeKit has, in a set command of a thermostat and the reading that goes with it */
const modeWords: [mode: string, words: RegExp][] = [
  ['OFF', /^off$/i],
  ['HEAT', /^(heat|heating|manual|manu)$/i],
  ['COOL', /^(cool|cooling)$/i],
  ['AUTO', /^auto$/i],
];

/**
 * The modes of a thermostat whose command lists them, like `mode:heat,auto,off` with
 * zigbee2mqtt or `controlMode:auto,manual,boost,...` with CUL_HM. Undefined unless there are two
 * to choose from. A mode HomeKit does not have, like a boost, heats.
 */
function listedModes(s: Jsonlist2Device, command: string): Mapping | undefined {
  const values = setValues(s, command);
  const modes = modeWords.flatMap(([mode, words]) => values.filter((value) => words.test(value)).map((value) => [mode, value] as const));
  const first = modes.filter(([mode], i) => modes.findIndex(([other]) => other === mode) === i);
  if (!s.Readings[command] || first.length < 2 || !first.some(([mode]) => mode === 'HEAT')) {
    return undefined;
  }

  return {
    reading: command,
    values: [...modes.map(([mode, value]) => `${value}:${mode}`), '/.*/:HEAT'],
    cmds: first.map(([mode, value]) => `${mode}:${command} ${value}`),
  };
}

/** ZWave lists the commands for all modes there are, whatever the device can do. any thermostat can be heating or off. */
function zwaveModes(s: Jsonlist2Device): Mapping | undefined {
  if (!s.Readings.thermostatMode || !hasSet(s, 'tmOff') || !hasSet(s, 'tmHeating')) {
    return undefined;
  }
  // right after it was set the reading is `setTmOff`
  return { reading: 'thermostatMode', values: ['/^(off|setTmOff)$/:OFF', '/.*/:HEAT'], cmds: ['OFF:tmOff', 'HEAT:tmHeating'] };
}

/** the mode of a thermostat. one that can be off is not heating while it is, and may say itself whether it heats. */
export const thermostatMode: Rule = ({ s, target, isHMCCU }) => {
  if (
    isHMCCU ||
    (target.service_name !== 'thermostat' && target.service_name !== 'Thermostat') ||
    !target.mappings.TargetTemperature ||
    target.mappings.TargetHeatingCoolingState ||
    isMappedByUser(s, 'TargetHeatingCoolingState')
  ) {
    return false;
  }

  const mode = listedModes(s, 'mode') ?? listedModes(s, 'controlMode') ?? zwaveModes(s);
  if (!mode) {
    return false;
  }
  target.mappings.TargetHeatingCoolingState = mode;

  if (s.Readings.running_state) {
    target.mappings.CurrentHeatingCoolingState = { reading: 'running_state', values: ['/^idle/:OFF', '/^cool/:COOL', '/.*/:HEAT'] };
  } else if (mode.cmds?.some((cmd) => cmd.startsWith('OFF:')) && !target.mappings[CustomUUIDs.Actuation]) {
    // auto is no current state. what the thermostat does then is not known, and it is shown as heating
    const values = (mode.values as string[]).filter((pair) => /:(OFF|COOL)$/.test(pair));
    target.mappings.CurrentHeatingCoolingState = { reading: mode.reading as string, values: [...values, '/.*/:HEAT'] };
  }
  return true;
};

/** a valve position of zero, as `0`, `0.0` or with a unit behind it */
const valveClosed = '/^0+(\\.0+)?( |%|$)/';

/**
 * A thermostat says nothing about whether it is heating, unless a rule before this one has
 * found what does. With a valve position it is heating while the valve is open. Without one
 * nothing is known, and it is shown as heating.
 */
export const heatingStateDefault: Rule = ({ target }) => {
  if (target.service_name !== 'thermostat' || target.mappings.CurrentHeatingCoolingState) {
    return false;
  }

  const valve = target.mappings[CustomUUIDs.Actuation] as Mapping | undefined;
  if (valve?.reading !== undefined) {
    target.mappings.CurrentHeatingCoolingState = { reading: valve.reading, values: [valveClosed + ':OFF', '/.*/:HEAT'], default: 'HEAT' };
  } else {
    target.mappings.CurrentHeatingCoolingState = { default: 'HEAT' };
  }
  return true;
};

/** the left or the right side of the `from:to` pairs of a mapping, or undefined if one of them does not name a single value */
function namedValues(pairs: string[], side: 'from' | 'to'): string[] | undefined {
  const values: string[] = [];
  for (const pair of pairs) {
    const separator = pair.indexOf(':');
    const from = separator < 0 ? pair : pair.slice(0, separator);
    const value = side === 'from' || separator < 0 ? from : pair.slice(separator + 1);
    // a pattern on the left of a command stands for any number of values, and `#` on the right for the reading itself
    if (value === '' || value === '#' || (side === 'from' && /^\/.*\/$/.test(value))) {
      return undefined;
    }
    values.push(value);
  }
  return values;
}

/**
 * HomeKit offers Off, Heat, Cool and Auto for every thermostat unless it is told which of them
 * there are. Run once the homebridgeMapping attribute was applied: a mapping that says with
 * `valid` what to offer is left alone. Otherwise the target state offers the modes the mapping
 * has a command for, or without commands the modes its `values` can report. A thermostat without
 * a mapping for the target state can not be switched to anything, and is shown as heating.
 */
export function offerSupportedModes(target: { mappings: Mappings }): void {
  const entry = target.mappings.TargetHeatingCoolingState;
  if (entry === undefined) {
    target.mappings.TargetHeatingCoolingState = { default: 'HEAT', valid: ['HEAT'], readOnly: true };
    return;
  }

  if (Array.isArray(entry) || entry.valid !== undefined) {
    return;
  }

  let modes: string[] | undefined;
  if (Array.isArray(entry.cmds) && entry.cmds.length) {
    modes = namedValues(entry.cmds, 'from');
  } else if (Array.isArray(entry.values) && entry.values.length) {
    modes = namedValues(entry.values, 'to');
    if (modes && entry.default !== undefined) {
      modes.push(String(entry.default));
    }
  }

  if (modes?.length) {
    entry.valid = [...new Set(modes)];
  }
}
