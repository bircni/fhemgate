// sensors that tell one of two states: a contact, motion, presence, smoke, water, carbon monoxide
import type { Mapping } from '../../mapping/types.ts';
import type { Rule } from '../detect.ts';
import { hasSet, isMappedByUser } from '../inspect.ts';
import type { Jsonlist2Device } from '../types.ts';

interface Detector {
  /** the service in HomeKit */
  service: string;
  /** what else genericDeviceType can say for it */
  type?: string;
  characteristic: string;
  /** the readings that can tell it on a device that is only known to be such a sensor, the most telling first */
  readings: string[];
  /** what the reading says, in the words of all the modules */
  conversion: (reading: string) => Pick<Mapping, 'values' | 'valueOn'>;
}

/** a word for yes. CUL_HM adds the receiver, as in `on (to vccu)` */
const yes = 'on|1|[Tt]rue|TRUE';

const contact: Detector = {
  service: 'ContactSensor',
  type: 'contact',
  characteristic: 'ContactSensorState',
  readings: ['contact', 'state'],
  // a value that is neither is reported in the log, as nothing says which of the two it means. only for a
  // reading `contact` true is known to mean that the contact is closed, as zigbee2mqtt has it.
  conversion: (reading) => {
    const json = reading === 'contact';
    return {
      values: [
        `/^([Cc]lose|CLOSE|zu|geschlossen${json ? '|true' : ''})/:CONTACT_DETECTED`,
        `/^([Oo]pen|OPEN|[Tt]ilted|TILTED|auf|offen|gekippt${json ? '|false' : ''})/:CONTACT_NOT_DETECTED`,
      ],
    };
  },
};

const motion: Detector = {
  service: 'MotionSensor',
  type: 'motion',
  characteristic: 'MotionDetected',
  readings: ['motion', 'occupancy', 'state'],
  conversion: () => ({ valueOn: `/^(motion|${yes})\\b/` }),
};

const presence: Detector = {
  service: 'OccupancySensor',
  type: 'presence',
  characteristic: 'OccupancyDetected',
  readings: ['presence', 'occupancy', 'state'],
  conversion: () => ({ values: [`/^(present|occupied|${yes})\\b/:OCCUPANCY_DETECTED`, '/.*/:OCCUPANCY_NOT_DETECTED'] }),
};

const smoke: Detector = {
  service: 'SmokeSensor',
  type: 'smoke',
  characteristic: 'SmokeDetected',
  readings: ['smoke', 'state'],
  conversion: () => ({ values: [`/^(smoke|fire|alarm|${yes})\\b/:SMOKE_DETECTED`, '/.*/:SMOKE_NOT_DETECTED'] }),
};

const leak: Detector = {
  service: 'LeakSensor',
  type: 'leak',
  characteristic: 'LeakDetected',
  readings: ['water_leak', 'water', 'state'],
  // a rain sensor is none by itself, as HomeKit would raise an alarm at every rain, but can be named one
  conversion: () => ({ values: [`/^(wet|damp|rain|alarm|${yes})\\b/:LEAK_DETECTED`, '/.*/:LEAK_NOT_DETECTED'] }),
};

const carbonMonoxide: Detector = {
  service: 'CarbonMonoxideSensor',
  characteristic: 'CarbonMonoxideDetected',
  readings: ['carbon_monoxide', 'carbonmonoxide', 'state'],
  conversion: () => ({ values: [`/^(alarm|${yes})\\b/:CO_LEVELS_ABNORMAL`, '/.*/:CO_LEVELS_NORMAL'] }),
};

const detectors = [contact, motion, presence, smoke, leak, carbonMonoxide];

interface Finding {
  detector: Detector;
  reading: string;
}

/** the sensors of a hue bridge or deCONZ, by the end of their type: `ZHAWater`, `ZLLPresence`, `CLIPOpenClose` */
const hueSensors: [RegExp, Detector, string][] = [
  [/OpenClose$/, contact, 'state'],
  [/Presence$/, motion, 'state'],
  [/Water$/, leak, 'water'],
  [/Fire$/, smoke, 'state'],
  [/CarbonMonoxide$/, carbonMonoxide, 'carbonmonoxide'],
];

/** the sensors of EnOcean, by the subType without its number: `occupSensor.01` */
const enoceanSensors: Record<string, [Detector, string] | undefined> = {
  contact: [contact, 'state'],
  windowHandle: [contact, 'state'],
  occupSensor: [motion, 'motion'],
  smokeDetector: [smoke, 'state'],
  FRW: [smoke, 'state'],
  liquidLeakage: [leak, 'state'],
};

/** the readings of zigbee2mqtt, which are true or false. `occupancy` is what a motion detector reports, `presence` a radar. */
const zigbeeReadings: [string, Detector][] = [
  ['contact', contact],
  ['water_leak', leak],
  ['smoke', smoke],
  ['carbon_monoxide', carbonMonoxide],
  ['presence', presence],
  ['occupancy', motion],
];

/** what the device is by what its module says about it */
function findingOf(s: Jsonlist2Device): Finding | undefined {
  const subType = s.Attributes.subType ?? '';
  switch (s.Internals.TYPE) {
    case 'HUEDevice': {
      const found = hueSensors.find(([type]) => type.test(s.Internals.type ?? ''));
      return found && { detector: found[1], reading: found[2] };
    }
    case 'EnOcean': {
      const found = enoceanSensors[subType.replace(/\.\d+$/, '')];
      return found && { detector: found[0], reading: found[1] };
    }
    case 'CUL_HM':
      // the water detector is a threeStateSensor like the window handle, with the states dry, damp and wet
      if (subType === 'threeStateSensor' && /^HM-SEC-WDS/i.test(s.Attributes.model ?? '')) {
        return { detector: leak, reading: s.Readings.contact ? 'contact' : 'state' };
      }
      if (subType === 'motionDetector' || subType === 'motionAndBtn') {
        return { detector: motion, reading: 'motion' };
      }
      return subType === 'smokeDetector' ? { detector: smoke, reading: 'state' } : undefined;
    case 'MQTT2_DEVICE': {
      // a lamp or a plug can sense motion as well, and stays what it is
      const found = hasSet(s, 'on') ? undefined : zigbeeReadings.find(([reading]) => /^(true|false)$/i.test(s.Readings[reading]?.Value ?? ''));
      return found && { detector: found[1], reading: found[0] };
    }
    default:
      return undefined;
  }
}

/** the detector the genericDeviceType stands for */
function detectorNamed(name: string | undefined): Detector | undefined {
  return name === undefined ? undefined : detectors.find((detector) => detector.service === name || detector.type === name);
}

/** a sensor whose module says what it senses. a genericDeviceType that says something else is right. */
export const detector: Rule = ({ s, target, genericType }) => {
  const finding = findingOf(s);
  if (!finding || !s.Readings[finding.reading] || isMappedByUser(s, finding.detector.characteristic)) {
    return false;
  }
  if (genericType === undefined ? target.service_name !== undefined : detectorNamed(genericType) !== finding.detector) {
    return false;
  }

  target.service_name ??= finding.detector.service;
  target.mappings[finding.detector.characteristic] = { reading: finding.reading, ...finding.detector.conversion(finding.reading) };
  return true;
};

/**
 * A genericDeviceType that names a sensor, on a device no other rule has found one on, like a
 * dummy: the reading that is named after what it senses tells it, or else the state.
 */
export const namedDetector: Rule = ({ s, target, genericType }) => {
  const named = detectorNamed(genericType);
  if (!named || target.mappings[named.characteristic] || isMappedByUser(s, named.characteristic) || s.Internals.TYPE.startsWith('HMCCU')) {
    return false;
  }

  const reading = named.readings.find((name) => s.Readings[name]);
  if (reading === undefined) {
    return false;
  }
  target.mappings[named.characteristic] = { reading, ...named.conversion(reading) };
  return true;
};
