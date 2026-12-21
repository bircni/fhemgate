// what a device senses, recognised by its readings
import { CustomUUIDs } from '../../accessory/customCharacteristics.ts';
import type { Mapping } from '../../mapping/types.ts';
import type { PluginState } from '../../state/pluginState.ts';
import type { DetectionTarget, Rule } from '../detect.ts';
import { isMappedByUser } from '../inspect.ts';
import type { Jsonlist2Device } from '../types.ts';

export const lightLevel: Rule = ({ s, target }) => {
  if (s.Attributes.model?.toUpperCase() === 'HM-SEN-LI-O') {
    target.service_name = 'LightSensor';
    target.mappings.CurrentAmbientLightLevel = { reading: 'brightness', minValue: 0 };
  } else if (s.Readings.luminance) {
    if (!target.service_name) {
      target.service_name = 'LightSensor';
    }
    target.mappings.CurrentAmbientLightLevel = { reading: 'luminance', minValue: 0 };
  } else if (s.Readings.illuminance) {
    if (!target.service_name) {
      target.service_name = 'LightSensor';
    }
    target.mappings.CurrentAmbientLightLevel = { reading: 'illuminance', minValue: 0 };
  } else if (s.Readings.luminosity) {
    if (!target.service_name) {
      target.service_name = 'LightSensor';
    }
    target.mappings.CurrentAmbientLightLevel = { reading: 'luminosity', minValue: 0, factor: 1 / 0.265 };
  } else {
    return false;
  }
  return true;
};

/**
 * A brightness in lux beside what the device was recognised by: a reading `lux`, as the sensors
 * of a hue bridge have, or the `brightness` of the EnOcean sensors, which is one in lux as well.
 */
export const lux: Rule = ({ s, target }) => {
  const enocean = s.Internals.TYPE === 'EnOcean' && /^(occup|light)Sensor\b/.test(s.Attributes.subType ?? '');
  const reading = s.Readings.lux ? 'lux' : enocean && s.Readings.brightness ? 'brightness' : undefined;
  if (reading === undefined || target.mappings.CurrentAmbientLightLevel || isMappedByUser(s, 'CurrentAmbientLightLevel')) {
    return false;
  }

  target.service_name ??= 'LightSensor';
  target.mappings.CurrentAmbientLightLevel = { reading, minValue: 0 };
  return true;
};

/** the air quality is judged from the voc or co2 concentration in ppm */
export const airQuality: Rule = ({ s, target, state }) => {
  let mapping: Mapping;
  if (s.Readings.voc) {
    if (!target.service_name) {
      target.service_name = 'AirQualitySensor';
    }
    mapping = { reading: 'voc' };
    target.mappings.AirQuality = mapping;
  } else if (s.Readings.co2) {
    if (!target.service_name) {
      target.service_name = 'AirQualitySensor';
    }
    mapping = { reading: 'co2' };
    target.mappings.AirQuality = mapping;
    target.mappings.CarbonDioxideLevel = { reading: 'co2' };
  } else {
    return false;
  }

  mapping.reading2homekit = ppm2airQuality.bind(null, state, mapping);
  return true;
};

function ppm2airQuality(state: PluginState, _mapping: Mapping, orig: string): number {
  const { AirQuality } = state.hap.Characteristic;
  const ppm = parseInt(orig);
  if (ppm > 1500) {
    return AirQuality.POOR;
  } else if (ppm > 1000) {
    return AirQuality.INFERIOR;
  } else if (ppm > 800) {
    return AirQuality.FAIR;
  } else if (ppm > 600) {
    return AirQuality.GOOD;
  } else if (ppm > 0) {
    return AirQuality.EXCELLENT;
  } else {
    return AirQuality.UNKNOWN;
  }
}

const isNumber = (s: Jsonlist2Device, reading: string): boolean => !isNaN(parseInt(s.Readings[reading]?.Value ?? ''));

/**
 * The battery, in the readings fhem modules agree on: `battery` is either a level in percent, or
 * `ok` and anything else. Newer modules have the level in `batteryPercent` and the word in
 * `batteryState`. The word says best whether the battery is low, a level alone is low up to 20 %.
 */
export const battery: Rule = ({ s, target }) => {
  // pilight has 1 for a battery that is fine, and 0 for one that is low
  if (s.Internals.TYPE.startsWith('pilight') && /^[01]$/.test(s.Readings.battery?.Value ?? '')) {
    target.mappings.StatusLowBattery = { reading: 'battery', values: ['1:BATTERY_LEVEL_NORMAL', '0:BATTERY_LEVEL_LOW'] };
    return true;
  }

  const level = ['battery', 'batteryPercent'].find((reading) => isNumber(s, reading));
  const word = level === 'battery' ? undefined : ['battery', 'batteryState'].find((reading) => s.Readings[reading]);
  if (level !== undefined) {
    target.mappings.BatteryLevel = { reading: level };
  }

  if (word === 'battery') {
    target.mappings.StatusLowBattery = { reading: word, values: ['ok:BATTERY_LEVEL_NORMAL', '/.*/:BATTERY_LEVEL_LOW'] };
  } else if (word !== undefined) {
    target.mappings.StatusLowBattery = { reading: word, values: ['/^(ok|unknown)/:BATTERY_LEVEL_NORMAL', '/.*/:BATTERY_LEVEL_LOW'] };
  } else if (level !== undefined) {
    target.mappings.StatusLowBattery = { reading: level, threshold: 20, values: ['0:BATTERY_LEVEL_LOW', '1:BATTERY_LEVEL_NORMAL'] };
  }
  return level !== undefined || word !== undefined;
};

export const firmware: Rule = ({ s, target }) => {
  if (s.Readings['D-firmware']) {
    target.mappings.FirmwareRevision = { reading: 'D-firmware', _isInformation: true };
  } else if (s.Readings.firmware) {
    target.mappings.FirmwareRevision = { reading: 'firmware', _isInformation: true };
  } else {
    return false;
  }
  //FIXME: add swversion internal for HUEDevices
  return true;
};

export const reachable: Rule = ({ s, target }) => {
  if (!s.Readings.reachable) {
    return false;
  }

  target.mappings.Reachable = { reading: 'reachable' };
  return true;
};

/** the door of a contact that is a garage door by its genericDeviceType. HomeKit has no such state for a contact sensor. */
function mapGarageDoor(target: DetectionTarget, reading: string, closed: string): void {
  if (target.service_name === 'GarageDoorOpener') {
    target.mappings.CurrentDoorState = { reading, values: [closed + ':CLOSED', '/.*/:OPEN'] };
  }
}

/** the window contact of the FHT80 */
export const fhttk: Rule = ({ s, target }) => {
  if (s.Internals.TYPE !== 'CUL_FHTTK') {
    return false;
  }

  if (!target.service_name) {
    target.service_name = 'ContactSensor';
  }
  target.mappings.ContactSensorState = { reading: 'Window', values: ['/^Closed/:CONTACT_DETECTED', '/.*/:CONTACT_NOT_DETECTED'] };
  mapGarageDoor(target, 'Window', '/^Closed/');
  return true;
};

export const maxShutterContact: Rule = ({ s, target }) => {
  if (s.Internals.TYPE !== 'MAX' || s.Internals.type !== 'ShutterContact') {
    return false;
  }

  target.service_name = 'ContactSensor';
  target.mappings.ContactSensorState = { reading: 'state', values: ['closed:CONTACT_DETECTED', '/.*/:CONTACT_NOT_DETECTED'] };
  return true;
};

/** the HomeMatic contacts with the states closed, tilted and open */
export const threeStateSensor: Rule = ({ s, target }) => {
  // the water detector is one of them by its subType, and was recognised as what it is
  if (s.Attributes.subType !== 'threeStateSensor' || target.mappings.LeakDetected) {
    return false;
  }

  if (!target.service_name) {
    target.service_name = 'ContactSensor';
  }
  target.mappings.ContactSensorState = { reading: 'contact', values: ['/^closed/:CONTACT_DETECTED', '/.*/:CONTACT_NOT_DETECTED'] };
  mapGarageDoor(target, 'contact', '/^closed/');
  return true;
};

// the lowest temperature homekit takes, as hap itself has it. a higher floor would clip real
// readings of a freezer or an outdoor sensor in a cold winter
export const minTemperature = -270;

export const temperature: Rule = ({ s, target }) => {
  if (s.Readings['measured-temp']) {
    if (!target.service_name) {
      target.service_name = 'thermometer';
    }
    target.mappings.CurrentTemperature = { reading: 'measured-temp', minValue: minTemperature };
  } else if (s.Readings.temperature) {
    if (!target.service_name) {
      target.service_name = 'thermometer';
    }
    target.mappings.CurrentTemperature = { reading: 'temperature', minValue: minTemperature };
  } else {
    return false;
  }
  return true;
};

export const humidity: Rule = ({ s, target }) => {
  if (!s.Readings.humidity) {
    return false;
  }

  if (!target.service_name) {
    target.service_name = 'HumiditySensor';
  }
  target.mappings.CurrentRelativeHumidity = { reading: 'humidity' };
  return true;
};

export const pressure: Rule = ({ s, target }) => {
  if (!s.Readings.pressure) {
    return false;
  }

  target.mappings[CustomUUIDs.AirPressure] = { name: 'AirPressure', reading: 'pressure', format: 'UINT16', factor: 1 };
  return true;
};
