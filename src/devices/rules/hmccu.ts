// HomeMatic and HomeMatic IP devices behind a CCU, through the HMCCU modules (HMCCUCHN and HMCCUDEV).
//
// HMCCU derives its reading names from the ccu datapoints and the exact spelling depends on
// the ccureadingformat attribute: STATE, state, 1.STATE or ABC1234567:1.STATE are all the
// same datapoint. readings are therefore looked up by datapoint name instead of being hardcoded.
import { CustomUUIDs } from '../../accessory/customCharacteristics.ts';
import type { Mapping } from '../../mapping/types.ts';
import type { DetectionTarget, Rule } from '../detect.ts';
import { hasSet, isMappedByUser } from '../inspect.ts';
import type { Jsonlist2Device } from '../types.ts';
import { minTemperature } from './sensors.ts';

/** all readings that carry the datapoint, least qualified first */
export function hmccuReadings(s: Jsonlist2Device, datapoint: string): string[] {
  const re = new RegExp('^(.*[.:])?' + datapoint + '$', 'i');

  const readings: string[] = [];
  for (const reading in s.Readings) {
    if (reading.match(re)) {
      readings.push(reading);
    }
  }

  return readings.sort((a, b) => a.length - b.length || a.localeCompare(b));
}

/**
 * the reading of a measured datapoint. a bare lower case name is left out, hmccu names readings
 * of its own like that: voltage is the OPERATING_VOLTAGE of the device, not the measured VOLTAGE.
 */
export function hmccuMeasurement(s: Jsonlist2Device, datapoint: string): string | undefined {
  const readings = hmccuReadings(s, datapoint).filter((reading) => reading.endsWith(datapoint) || /[.:]/.test(reading));
  return hmccuReading(s, datapoint, readings);
}

/** the channel pinned by attr controldatapoint/statedatapoint for the datapoint, if any */
export function hmccuChannel(s: Jsonlist2Device, datapoint: string): string | undefined {
  for (const attr of ['controldatapoint', 'statedatapoint']) {
    const spec = s.Attributes[attr];
    if (!spec) {
      continue;
    }

    const match = spec.match(/^(?:.*:)?(\d+)\.(.+)$/);
    if (match && (match[2] as string).toUpperCase() === datapoint.toUpperCase()) {
      return match[1];
    }
  }

  return undefined;
}

/** the place of a door, from its DOOR_STATE, as a number or the word HMCCU makes of it; undefined if unknown */
function doorPlace(orig: string): 'OPEN' | 'CLOSED' | undefined {
  const value = orig.trim().toUpperCase();
  if (value === '0' || value === 'CLOSED') {
    return 'CLOSED';
  }
  if (value === '1' || value === '2' || value === 'OPEN' || value === 'VENTILATION_POSITION') {
    return 'OPEN';
  }
  return undefined;
}

// CurrentDoorState: OPEN 0, CLOSED 1, STOPPED 4
function door2current(orig: string): number {
  const place = doorPlace(orig);
  return place === 'OPEN' ? 0 : place === 'CLOSED' ? 1 : 4;
}

// TargetDoorState: OPEN 0, CLOSED 1; nothing while the place of the door is unknown
function door2target(orig: string): number | undefined {
  const place = doorPlace(orig);
  return place === 'OPEN' ? 0 : place === 'CLOSED' ? 1 : undefined;
}

/** the reading to use for the datapoint, honoring the pinned channel */
export function hmccuReading(s: Jsonlist2Device, datapoint: string, readings = hmccuReadings(s, datapoint)): string | undefined {
  if (!readings.length) {
    return undefined;
  }

  const channel = hmccuChannel(s, datapoint);
  if (channel !== undefined) {
    const re = new RegExp('(^|[.:])' + channel + '\\.' + datapoint + '$', 'i');
    for (const reading of readings) {
      if (reading.match(re)) {
        return reading;
      }
    }
  }

  return readings[0];
}

/**
 * the control channel of an HMCCUDEV, from the cd= of its definition. attr controldatapoint
 * takes its place in HMCCU, so there is none while that attribute is set.
 */
export function hmccuControlChannel(s: Jsonlist2Device): string | undefined {
  if (s.Attributes.controldatapoint) {
    return undefined;
  }

  const match = (s.Internals.DEF ?? '').match(/(?:^|\s)cd=(?:\S*:)?(\d+)\./);
  return match ? match[1] : undefined;
}

/** the [<channel>.]<datapoint> argument for 'set <device> datapoint ...' */
export function hmccuDatapoint(s: Jsonlist2Device, reading: string | undefined, datapoint: string): string {
  // a venetian blind reads LEVEL_2 on its state channel (sd=) but only takes it on its control
  // channel (cd=), so the datapoint goes to the control channel where the device has it there
  const control = hmccuControlChannel(s);
  if (control !== undefined && hmccuChannel(s, datapoint) === undefined) {
    const re = new RegExp('(^|[.:])' + control + '\\.' + datapoint + '$', 'i');
    if (hmccuReadings(s, datapoint).some((r) => r.match(re))) {
      return control + '.' + datapoint;
    }
  }

  const match = reading ? reading.match(/(?:^|[.:])(\d+)\.[^.:]+$/) : null;
  if (match) {
    return match[1] + '.' + datapoint;
  }

  const channel = hmccuChannel(s, datapoint);
  if (channel !== undefined) {
    return channel + '.' + datapoint;
  }

  return datapoint;
}

/**
 * true if HMCCU scales a level datapoint (LEVEL, LEVEL_2) to 0-100. it does so on its own, as it
 * gives those datapoints the unit 100%, but attr ccuscaleval takes the place of that: once the
 * attribute is set, only a rule of its own scales the datapoint, and without one it stays 0.0-1.0.
 */
export function hmccuScalesLevel(s: Jsonlist2Device, datapoint = 'LEVEL'): boolean {
  if (!s.Attributes.ccuscaleval) {
    return true;
  }

  const rule = new RegExp('^([0-9]{1,2}\\.)?' + datapoint + '$', 'i');
  for (const spec of s.Attributes.ccuscaleval.split(',')) {
    const parts = spec.replace(/^!/, '').split(':') as [string, ...string[]];
    if (parts.length >= 2 && (parts[0] === '' || parts[0].match(rule))) {
      return true;
    }
  }

  return false;
}

/**
 * The words HMCCU puts into a level reading in place of its ends, as the state values of the
 * device say: a light that is off has the LEVEL off, a blind that is open has the LEVEL open.
 */
const LEVEL_WORDS: Record<string, number> = { off: 0, closed: 0, on: 1, open: 1 };

/** a level that is a word in place of a number, as 0 or 1, the ends of the datapoint */
function levelOfWord(orig: string): number | undefined {
  return LEVEL_WORDS[orig.trim().toLowerCase()];
}

// LEVEL is 0-100 as HMCCU scales it, else a 0.0-1.0 datapoint (levelFactor 100); HomeKit wants 0-100
function level2homekit(mapping: Mapping, orig: string): number | undefined {
  const word = levelOfWord(orig);
  if (word !== undefined) {
    // the end of the range, whatever the reading is scaled to
    return word * 100;
  }

  let value = parseFloat(orig);
  if (isNaN(value)) {
    return undefined;
  }

  value = Math.round(value * (mapping.levelFactor as number));

  return value < 0 ? 0 : value > 100 ? 100 : value;
}

/**
 * The words HMCCU puts into a set point reading in place of its ends: 4.5 degrees, which turns
 * the thermostat off, reads off and 30.5 degrees, which keeps the valve open, reads on.
 */
const SETPOINT_WORDS: Record<string, number> = { off: 4.5, on: 30.5 };

// the set point in degrees, also where HMCCU has made a word of it, kept within 4.5 to 30.5
function setpoint2homekit(orig: string): number | undefined {
  const word = SETPOINT_WORDS[orig.trim().toLowerCase()];
  if (word !== undefined) {
    return word;
  }

  const value = parseFloat(orig);
  if (isNaN(value)) {
    return undefined;
  }

  return value < 4.5 ? 4.5 : value > 30.5 ? 30.5 : value;
}

function homekit2level(mapping: Mapping, orig: number): number {
  return Math.round((orig / (mapping.levelWriteFactor as number)) * 1000) / 1000;
}

// slat position: the datapoint runs 0-100 or 0.0-1.0 (closed to open), homekit wants -90..90 degrees
function level2tilt(mapping: Mapping, orig: string): number | undefined {
  let value = parseFloat(orig);
  if (isNaN(value)) {
    return undefined;
  }

  value = Math.round(value * (mapping.levelFactor as number) * 1.8 - 90);

  return value < -90 ? -90 : value > 90 ? 90 : value;
}

function tilt2level(mapping: Mapping, orig: number): number {
  const factor = mapping.levelWriteFactor as number;
  // a percentage goes out whole: HMCCU takes a value between 1 and 2 for the raw datapoint
  if (factor === 1) {
    return Math.round((orig + 90) / 1.8);
  }

  return Math.round(((orig + 90) / 1.8 / factor) * 1000) / 1000;
}

/** the level reading of a light or blind and its scale, as the log line names them */
function levelShown(s: Jsonlist2Device, sets: string, LEVEL: string, levelFactor: number): string {
  const PCT = sets.match(/(^| )pct\b/) ? hmccuReading(s, 'pct') : undefined;
  return PCT ? PCT + ' x1' : LEVEL + ' x' + levelFactor;
}

/**
 * the roles of the channels of the device, upper case and joined by commas. hmccu 5 sets the roles
 * of the state and control channel as ccurolestate and ccurolectrl. ccurole is kept for older
 * versions and for setting the role by hand.
 */
function hmccuRoles(s: Jsonlist2Device): string {
  return [s.Internals.ccurole || s.Attributes.ccurole, s.Internals.ccurolectrl, s.Internals.ccurolestate]
    .filter((role, i, roles): role is string => Boolean(role) && roles.indexOf(role) === i)
    .join(',')
    .toUpperCase();
}

/**
 * Whether HMCCU may still have to read from the CCU what the device is. After a start of fhem it
 * does so some seconds later, or minutes when the CCU was not there yet, and sends no event for it.
 * Until then the device has no roles and hardly a set command. A device HMCCU does not know well
 * never gets a role.
 */
export function awaitsCcu(s: Jsonlist2Device): boolean {
  return (s.Internals.TYPE === 'HMCCUCHN' || s.Internals.TYPE === 'HMCCUDEV') && hmccuRoles(s) === '';
}

/** the reading of the brightness the device measures, in lux */
function hmccuIllumination(s: Jsonlist2Device): string | undefined {
  return hmccuReading(s, 'ILLUMINATION') || hmccuReading(s, 'CURRENT_ILLUMINATION') || hmccuReading(s, 'AVERAGE_ILLUMINATION');
}

/**
 * HmIP weather stations (WEATHER_TRANSMIT) have no HMCCU mapping and are left to the general rules,
 * which know temperature and humidity but none of the brightness datapoints. their brightness is
 * a light sensor service of its own, as for motion detectors. this rule runs last: a mapping
 * without a service of its own lands on the service named before it, so the battery would
 * otherwise end up on the light sensor. a station the general rules found nothing else on is a
 * light sensor.
 */
export const hmccuWeatherLight: Rule = ({ s, target }) => {
  if ((s.Internals.TYPE !== 'HMCCUCHN' && s.Internals.TYPE !== 'HMCCUDEV') || !hmccuRoles(s).match(/WEATHER/)) {
    return false;
  }

  const LUX = hmccuIllumination(s);
  if (!LUX || target.mappings.CurrentAmbientLightLevel || target.mappings['LightSensor#CurrentAmbientLightLevel']) {
    return false;
  }

  if (target.service_name) {
    target.mappings['LightSensor#CurrentAmbientLightLevel'] = { reading: LUX, minValue: 0 };
  } else {
    target.service_name = 'LightSensor';
    target.mappings.CurrentAmbientLightLevel = { reading: LUX, minValue: 0 };
  }
  return true;
};

/** for how long what HomeKit asked for counts more than what the device reports, which takes a moment to follow */
const REPORT_DELAY = 5000;

/**
 * The colour of a HmIP-RGBW. Its first channel has the datapoints HUE and SATURATION in every mode
 * of the device, also where it is a dimmer for white light, and no reading tells the mode. So the
 * colour is only there if the homebridgeMapping asks for it with `Hue=HUE Saturation=SATURATION`.
 *
 * The CCU refuses a hue or saturation that comes without the brightness (MISSING_NON_OPTIONAL_PARAMETER),
 * and `set datapoint` hands it one after the other. `set color` sends all three as one value: the
 * brightness and the saturation in percent, the hue in degrees.
 */
export const hmccuColour: Rule = ({ s, target, state, isHMCCU }) => {
  const HUE = hmccuReading(s, 'HUE');
  const SATURATION = hmccuReading(s, 'SATURATION');
  const { On: on, Brightness: brightness } = target.mappings as Record<string, Mapping | undefined>;
  if (!isHMCCU || !HUE || !SATURATION || !hasSet(s, 'color') || !on || !brightness || !(isMappedByUser(s, 'Hue') || isMappedByUser(s, 'Saturation'))) {
    return false;
  }

  const cached = state.cache.values as Record<string, string | undefined>;
  const hueId = `${s.Internals.NAME}-${HUE}`;
  const saturationId = `${s.Internals.NAME}-${SATURATION}`;
  const levelId = `${s.Internals.NAME}-${brightness.reading}`;

  // HomeKit switches the light on and sets its brightness and colour at once, before the device reports any of it
  let asked = { level: 0, until: 0 };
  const ask = (level: number) => (asked = { level, until: Date.now() + REPORT_DELAY });
  const convertLevel = brightness.homekit2reading as (level: number) => unknown;
  brightness.homekit2reading = (level: number) => {
    ask(level);
    return convertLevel(level);
  };
  on.homekit2reading = (value: unknown) => {
    ask(value ? 100 : 0);
    return value ? 1 : 0;
  };

  const command = () => {
    // a colour switches a light on that is off, as bright as `set on` does
    const reported = level2homekit(brightness, cached[levelId] ?? '') || 100;
    const level = Date.now() < asked.until ? asked.level : reported;
    const hue = Math.round(Number(cached[hueId] ?? 0)) % 360;
    return `${Math.round(level)} ${hue} ${Math.round(saturation2percent(cached[saturationId] ?? '1.0'))}`;
  };

  // what is set is kept as if the device had reported it: HomeKit sets the hue and the saturation one after the other
  target.mappings.Hue = {
    reading: HUE,
    cmd: 'color',
    homekit2reading: (hue: number) => {
      cached[hueId] = String(Math.round(hue));
      return command();
    },
  };
  target.mappings.Saturation = {
    reading: SATURATION,
    cmd: 'color',
    reading2homekit: saturation2percent,
    homekit2reading: (saturation: number) => {
      cached[saturationId] = saturation === 100 ? '1.0' : String(saturation / 100);
      return command();
    },
  };
  return true;
};

/** 0.0 to 1.0, or a percentage if HMCCU scales it like a level */
function saturation2percent(orig: string): number {
  const value = parseFloat(orig);
  return value > 1 ? value : Math.round(value * 100);
}

/**
 * Sets up the mappings for a HMCCUCHN/HMCCUDEV device. Returns false if the device is none of
 * the types handled here, in which case the general rules are left to recognise it.
 */
export function hmccuMappings(accessory: DetectionTarget, s: Jsonlist2Device, genericType: string | undefined): boolean {
  const log = accessory.log;
  const sets = s.PossibleSets || '';

  const ccutype = s.Internals.ccutype || '';
  const ccurole = hmccuRoles(s);

  const hasOnOff = Boolean(sets.match(/(^| )on\b/) && sets.match(/(^| )off\b/));

  const LEVEL = hmccuReading(s, 'LEVEL');
  const STATE = hmccuReading(s, 'STATE');
  // homematic ip names the set point SET_POINT_TEMPERATURE, classic homematic SET_TEMPERATURE.
  // the datapoint that matched is the one a 'set datapoint' has to name
  const SETPOINT_DATAPOINT = ['SET_POINT_TEMPERATURE', 'SET_TEMPERATURE', 'SETPOINT'].find((dp) => hmccuReading(s, dp)) || 'SET_POINT_TEMPERATURE';
  const SETPOINT = hmccuReading(s, SETPOINT_DATAPOINT);
  const ACTUAL = hmccuReading(s, 'ACTUAL_TEMPERATURE');
  const HUMIDITY = hmccuReading(s, 'HUMIDITY');

  const MOTION = hmccuReading(s, 'MOTION');
  const PRESENCE = hmccuReading(s, 'PRESENCE_DETECTION_STATE');
  const SMOKE = hmccuReading(s, 'SMOKE_DETECTOR_ALARM_STATUS');
  const WATER = hmccuReading(s, 'WATERLEVEL_DETECTED') || hmccuReading(s, 'MOISTURE_DETECTED');
  const DOOR = hmccuReading(s, 'DOOR_STATE');
  const LOCK = hmccuReading(s, 'LOCK_STATE');
  const LUX = hmccuIllumination(s);

  let type = genericType;
  if (type === undefined) {
    // contact roles have to be tested before the blind roles: SHUTTER_CONTACT would
    // otherwise be taken for a shutter actuator.
    if (ccurole.match(/DOOR_RECEIVER/)) {
      type = 'garage';
    } else if (ccurole.match(/(DOOR_LOCK_STATE_TRANSMITTER|KEYMATIC)/)) {
      type = 'lock';
    } else if (ccurole.match(/(SHUTTER_CONTACT|CONTACT_TRANSCEIVER|ROTARY_HANDLE)/)) {
      type = 'contact';
    } else if (ccurole.match(/MOTIONDETECTOR/)) {
      type = 'motion';
    } else if (ccurole.match(/PRESENCEDETECTOR/)) {
      type = 'presence';
    } else if (ccurole.match(/SMOKE_DETECTOR/)) {
      type = 'smoke';
    } else if (ccurole.match(/(WATER_DETECTION|WATER_TRANSMITTER)/)) {
      type = 'leak';
    } else if (ccurole.match(/(BLIND|SHUTTER)/)) {
      type = 'blind';
    } else if (ccurole.match(/DIMMER/)) {
      type = 'light';
    } else if (ccurole.match(/(CLIMATECONTROL|THERMALCONTROL|HEATING)/)) {
      type = 'thermostat';
    } else if (ccurole.match(/SWITCH/)) {
      type = 'switch';
    } else if (ccutype.match(/(BROLL|FROLL|BBL|FBL|DRBLI|BLIND|-BL\d)/i)) {
      type = 'blind';
    } else if (ccutype.match(/(BDT|PDT|FDT|DIM)/i)) {
      type = 'light';
    } else if (ccutype.match(/(SWDO|SWDM|SCI|SRH)/i)) {
      type = 'contact';
    } else if (SETPOINT) {
      type = 'thermostat';
    } else if (MOTION) {
      type = 'motion';
    } else if (PRESENCE) {
      type = 'presence';
    } else if (SMOKE) {
      type = 'smoke';
    } else if (WATER) {
      type = 'leak';
      // a bare LEVEL/STATE datapoint is not enough on its own: sensors have those too, and
      // guessing actuator from them turns e.g. a window contact into a switch. only fall
      // back to them when the device also offers a way to actually set the datapoint.
    } else if (LEVEL && (hasOnOff || sets.match(/(^| )pct\b/))) {
      type = 'light';
    } else if (STATE && hasOnOff) {
      type = 'switch';
    }
  }

  // a garage door without a DOOR_STATE is left to the generic rule, which moves it by its state
  if (type === 'garage' && !DOOR) {
    type = undefined;
  }

  // so is a lock without a reading for its bolt, which is set with `set lock` and `set unlock`
  if (type === 'lock' && !LOCK && !STATE) {
    type = undefined;
  }

  if (
    type === undefined ||
    !['blind', 'light', 'switch', 'outlet', 'thermostat', 'contact', 'motion', 'presence', 'smoke', 'leak', 'garage', 'lock'].includes(type)
  ) {
    log.info(s.Internals.NAME + ' (' + (ccutype || '?') + '/' + (ccurole || '?') + '): no HMCCU mapping, using generic autodetection');
    return false;
  }

  const levelFactor = hmccuScalesLevel(s) ? 1 : 100;

  // a lamp on a switch actuator, given genericDeviceType light, has no LEVEL to dim it. it is
  // switched by STATE like a switch and keeps the metering of the actuator
  const onOffLight = type === 'light' && !LEVEL && Boolean(STATE);

  if ((type === 'blind' || type === 'light') && !onOffLight) {
    if (!LEVEL) {
      log.error(s.Internals.NAME + ': detected as ' + type + ' but has no LEVEL reading');
      return false;
    }

    // 'set <device> pct' takes a percentage, 'set <device> datapoint' takes the raw datapoint
    const usePct = Boolean(sets.match(/(^| )pct\b/));
    const levelCmd = usePct ? 'pct' : 'datapoint ' + hmccuDatapoint(s, LEVEL, 'LEVEL');
    const writeFactor = usePct ? 1 : levelFactor;

    // a pct reading, as ccureadingname makes one, is the level in percent and stays a number
    // where HMCCU puts a word into LEVEL. it is read where the device is set by pct as well.
    const PCT = usePct ? hmccuReading(s, 'pct') : undefined;
    const levelReading = PCT ?? LEVEL;
    const readFactor = PCT ? 1 : levelFactor;

    if (!usePct && !sets.match(/(^| )datapoint\b/)) {
      log.warn(s.Internals.NAME + ': neither set pct nor set datapoint available, ' + type + ' will not be controllable');
    }

    if (type === 'blind') {
      accessory.service_name = 'blind';

      const currentPosition: Mapping = { reading: levelReading, levelFactor: readFactor };
      const targetPosition: Mapping = { reading: levelReading, cmd: levelCmd, delay: true, levelFactor: readFactor, levelWriteFactor: writeFactor };
      accessory.mappings.CurrentPosition = currentPosition;
      accessory.mappings.TargetPosition = targetPosition;

      currentPosition.reading2homekit = level2homekit.bind(null, currentPosition);
      targetPosition.reading2homekit = level2homekit.bind(null, targetPosition);
      targetPosition.homekit2reading = homekit2level.bind(null, targetPosition);

      // HmIP ACTIVITY_STATE / classic DIRECTION: 1 = up/opening, 2 = down/closing
      const ACTIVITY = hmccuReading(s, 'ACTIVITY_STATE') || hmccuReading(s, 'DIRECTION');
      if (ACTIVITY) {
        accessory.mappings.PositionState = {
          reading: ACTIVITY,
          values: ['/^(1|UP|up|OPENING|opening)$/:INCREASING', '/^(2|DOWN|down|CLOSING|closing)$/:DECREASING', '/.*/:STOPPED'],
        };
      }

      // venetian blinds (HmIP-BBL/FBL) expose the slat position as LEVEL_2. homekit wants a
      // tilt angle of -90..90, so closed slats (0) map to -90 and open slats (100, or 1.0) to 90.
      // horizontal is assumed; use homebridgeMapping for blinds with vertical slats.
      // an actor that can drive slats but has none configured, like a HmIP-DRBLI4 channel for
      // a roller shutter, has the datapoint all the same and leaves it empty: that has no slats.
      const LEVEL_2 = hmccuReading(s, 'LEVEL_2');
      if (LEVEL_2 && (s.Readings[LEVEL_2]?.Value ?? '').trim() !== '') {
        const slatDatapoint = hmccuDatapoint(s, LEVEL_2, 'LEVEL_2');

        const tiltFactor = hmccuScalesLevel(s, 'LEVEL_2') ? 1 : 100;
        const currentTilt: Mapping = { reading: LEVEL_2, levelFactor: tiltFactor };
        const targetTilt: Mapping = {
          reading: LEVEL_2,
          delay: true,
          cmd: 'datapoint ' + slatDatapoint,
          levelFactor: tiltFactor,
          levelWriteFactor: tiltFactor,
        };
        accessory.mappings.CurrentHorizontalTiltAngle = currentTilt;
        accessory.mappings.TargetHorizontalTiltAngle = targetTilt;

        currentTilt.reading2homekit = level2tilt.bind(null, currentTilt);
        targetTilt.reading2homekit = level2tilt.bind(null, targetTilt);
        targetTilt.homekit2reading = tilt2level.bind(null, targetTilt);
      }
    } else {
      accessory.service_name = 'light';

      // off is 0, also as the word HMCCU puts into LEVEL for it
      const on: Mapping = { reading: levelReading, valueOff: '/^(0(\\.0*)?|[Oo]ff|OFF)$/' };
      accessory.mappings.On = on;
      if (hasOnOff) {
        on.cmdOn = 'on';
        on.cmdOff = 'off';
      } else {
        const dp = hmccuDatapoint(s, LEVEL, 'LEVEL');
        on.cmdOn = 'datapoint ' + dp + ' ' + (levelFactor === 1 ? 100 : 1);
        on.cmdOff = 'datapoint ' + dp + ' 0';
      }
      // both are full brightness, which a lamp can take five seconds to report
      if (!isMappedByUser(s, 'On')) {
        on.readingWhenOn = readFactor === 1 ? '100' : '1.0';
      }

      const brightness: Mapping = { reading: levelReading, cmd: levelCmd, delay: true, levelFactor: readFactor, levelWriteFactor: writeFactor };
      accessory.mappings.Brightness = brightness;
      brightness.reading2homekit = level2homekit.bind(null, brightness);
      brightness.homekit2reading = homekit2level.bind(null, brightness);
    }
  } else if (type === 'switch' || type === 'outlet' || onOffLight) {
    if (!STATE) {
      log.error(s.Internals.NAME + ': detected as ' + type + ' but has no STATE reading');
      return false;
    }

    accessory.service_name = type;
    const on: Mapping = { reading: STATE, valueOn: '/^(1|[Tt]rue|TRUE|[Oo]n|ON)$/' };
    accessory.mappings.On = on;

    if (hasOnOff) {
      on.cmdOn = 'on';
      on.cmdOff = 'off';
    } else {
      const dp = hmccuDatapoint(s, STATE, 'STATE');
      on.cmdOn = 'datapoint ' + dp + ' true';
      on.cmdOff = 'datapoint ' + dp + ' false';
    }
  } else if (type === 'thermostat') {
    if (!SETPOINT) {
      log.error(s.Internals.NAME + ': detected as thermostat but has no set point reading');
      return false;
    }

    accessory.service_name = 'thermostat';

    const tempCmd = sets.match(/(^| )desired-temp\b/) ? 'desired-temp' : 'datapoint ' + hmccuDatapoint(s, SETPOINT, SETPOINT_DATAPOINT);

    accessory.mappings.TargetTemperature = {
      reading: SETPOINT,
      cmd: tempCmd,
      delay: true,
      minValue: 4.5,
      maxValue: 30.5,
      minStep: 0.5,
      reading2homekit: setpoint2homekit,
    };

    if (ACTUAL) {
      accessory.mappings.CurrentTemperature = { reading: ACTUAL, minValue: minTemperature };
    }

    if (HUMIDITY) {
      accessory.mappings.CurrentRelativeHumidity = { reading: HUMIDITY };
    }

    // valve position doubles as the heating indicator for eTRVs
    if (LEVEL) {
      accessory.mappings.CurrentHeatingCoolingState = { reading: LEVEL, values: ['/^0(\\.0*)?$/:OFF', '/.*/:HEAT'] };

      const valve: Mapping = {
        reading: LEVEL,
        name: 'Actuation',
        format: 'UINT8',
        unit: 'PERCENTAGE',
        minValue: 0,
        maxValue: 100,
        minStep: 1,
        levelFactor: levelFactor,
      };
      accessory.mappings[CustomUUIDs.Actuation] = valve;
      valve.reading2homekit = level2homekit.bind(null, valve);
    }

    const MODE = hmccuReading(s, 'CONTROL_MODE') || hmccuReading(s, 'SET_POINT_MODE');
    if (MODE && sets.match(/(^| )auto\b/) && sets.match(/(^| )manu\b/)) {
      // these thermostats heat. cooling is not offered, and off only with an off command, as manu
      // heats again. both are still understood if they are asked for.
      const hasOff = !!sets.match(/(^| )off\b/);
      accessory.mappings.TargetHeatingCoolingState = {
        reading: MODE,
        delay: true,
        values: ['/^(0|AUTO|auto|AUTO-MODE)$/:AUTO', '/.*/:HEAT'],
        cmds: ['AUTO:auto', 'HEAT:manu', 'COOL:manu', 'OFF:' + (hasOff ? 'off' : 'manu')],
        valid: hasOff ? ['OFF', 'HEAT', 'AUTO'] : ['HEAT', 'AUTO'],
      };
    }
  } else if (type === 'garage' && DOOR) {
    accessory.service_name = 'garage';

    // HmIP-MOD-HO and the like: 0 = CLOSED, 1 = OPEN, 2 = VENTILATION_POSITION, 3 = POSITION_UNKNOWN.
    // the door stands open for ventilation, and stopped somewhere between where its place is unknown
    accessory.mappings.CurrentDoorState = { reading: DOOR, reading2homekit: door2current };
    // a door whose place is unknown is still on its way to where it was sent, so the target stays
    const targetDoorState: Mapping = { reading: DOOR, reading2homekit: door2target };
    if (sets.match(/(^| )open\b/) && sets.match(/(^| )close\b/)) {
      targetDoorState.cmds = ['OPEN:open', 'CLOSED:close'];
    } else if (sets.match(/(^| )datapoint\b/)) {
      // DOOR_COMMAND: 1 = OPEN, 3 = CLOSE
      const dp = hmccuDatapoint(s, DOOR, 'DOOR_COMMAND');
      targetDoorState.cmds = ['OPEN:datapoint ' + dp + ' 1', 'CLOSED:datapoint ' + dp + ' 3'];
    }
    accessory.mappings.TargetDoorState = targetDoorState;
  } else if (type === 'lock') {
    accessory.service_name = 'lock';

    // HmIP-DLD: LOCK_STATE 0 = UNKNOWN, 1 = LOCKED, 2 = UNLOCKED. a KeyMatic has a STATE instead,
    // which is true while it is unlocked.
    const bolt = (LOCK ?? STATE) as string;
    const secured = LOCK ? '/^(1|LOCKED|locked)$/:SECURED' : '/^(0|[Ff]alse|FALSE|LOCKED|locked)$/:SECURED';
    const unknown = LOCK ? ['/^(0|UNKNOWN|unknown)$/:UNKNOWN'] : [];
    accessory.mappings.LockCurrentState = { reading: bolt, values: [...unknown, secured, '/.*/:UNSECURED'] };
    const targetState: Mapping = { reading: bolt, values: [secured, '/.*/:UNSECURED'] };
    accessory.mappings.LockTargetState = targetState;

    if (hasSet(s, 'lock') && hasSet(s, 'unlock')) {
      targetState.cmds = ['SECURED:lock', 'UNSECURED:unlock'];
    } else if (hasSet(s, 'datapoint')) {
      // LOCK_TARGET_LEVEL: 0 = LOCKED, 1 = UNLOCKED, 2 = OPEN
      const dp = LOCK ? hmccuDatapoint(s, LOCK, 'LOCK_TARGET_LEVEL') : hmccuDatapoint(s, STATE, 'STATE');
      targetState.cmds = LOCK
        ? [`SECURED:datapoint ${dp} 0`, `UNSECURED:datapoint ${dp} 1`]
        : [`SECURED:datapoint ${dp} false`, `UNSECURED:datapoint ${dp} true`];
    } else {
      targetState.readOnly = true;
    }

    // opening the door is a push button, as it is for the other locks
    if (hasSet(s, 'open')) {
      accessory.mappings.TargetDoorState = { reading: '', default: 'CLOSED', timeout: 500, cmds: ['OPEN:open'] };
    }
  } else if (type === 'contact') {
    if (!STATE) {
      log.error(s.Internals.NAME + ': detected as contact but has no STATE reading');
      return false;
    }

    accessory.service_name = 'contact';

    // HmIP-SWDO/SWDM: 0 = closed, 1 = open. HmIP-SRH: 0 = closed, 1 = tilted, 2 = open.
    accessory.mappings.ContactSensorState = {
      reading: STATE,
      values: ['/^(0|CLOSED|closed|[Ff]alse|FALSE)$/:CONTACT_DETECTED', '/.*/:CONTACT_NOT_DETECTED'],
    };
  } else if (type === 'motion') {
    if (!MOTION) {
      log.error(s.Internals.NAME + ': detected as motion sensor but has no MOTION reading');
      return false;
    }

    accessory.service_name = 'MotionSensor';
    // hmccu converts MOTION to motion and noMotion by default
    accessory.mappings.MotionDetected = { reading: MOTION, valueOn: '/^(1|[Tt]rue|TRUE|[Oo]n|ON|motion)$/' };
  } else if (type === 'presence') {
    if (!PRESENCE) {
      log.error(s.Internals.NAME + ': detected as presence sensor but has no PRESENCE_DETECTION_STATE reading');
      return false;
    }

    accessory.service_name = 'OccupancySensor';
    // hmccu converts PRESENCE_DETECTION_STATE to presence and noPresence by default
    accessory.mappings.OccupancyDetected = {
      reading: PRESENCE,
      values: ['/^(1|[Tt]rue|TRUE|presence)$/:OCCUPANCY_DETECTED', '/.*/:OCCUPANCY_NOT_DETECTED'],
    };
  } else if (type === 'smoke') {
    if (!SMOKE) {
      log.error(s.Internals.NAME + ': detected as smoke detector but has no SMOKE_DETECTOR_ALARM_STATUS reading');
      return false;
    }

    accessory.service_name = 'SmokeSensor';

    // 0 = IDLE_OFF, 1 = PRIMARY_ALARM, 2 = INTRUSION_ALARM, 3 = SECONDARY_ALARM. the intrusion alarm is
    // the detector sounding as the siren of the burglar alarm, without smoke, so it is not smoke detected.
    accessory.mappings.SmokeDetected = {
      reading: SMOKE,
      values: ['/^(0|IDLE_OFF|idle_off|2|INTRUSION_ALARM|intrusion_alarm)$/:SMOKE_NOT_DETECTED', '/.*/:SMOKE_DETECTED'],
    };
  } else {
    if (!WATER) {
      log.error(s.Internals.NAME + ': detected as leak sensor but has no water detection reading');
      return false;
    }

    accessory.service_name = 'LeakSensor';
    accessory.mappings.LeakDetected = {
      reading: WATER,
      values: ['/^(0|[Ff]alse|FALSE)$/:LEAK_NOT_DETECTED', '/.*/:LEAK_DETECTED'],
    };
  }

  // battery, common to all HmIP battery powered devices
  if (!s.Readings.battery) {
    const LOWBAT = hmccuReading(s, 'LOW_BAT') || hmccuReading(s, 'LOWBAT');
    if (LOWBAT) {
      accessory.mappings.StatusLowBattery = {
        reading: LOWBAT,
        values: ['/^(0|[Ff]alse|FALSE|ok|OK)$/:BATTERY_LEVEL_NORMAL', '/.*/:BATTERY_LEVEL_LOW'],
      };
    }
  }

  // power measurement, e.g. HmIP-PSM / HmIP-BSM
  const POWER = hmccuMeasurement(s, 'POWER');
  const CURRENT = hmccuMeasurement(s, 'CURRENT');
  const VOLTAGE = hmccuMeasurement(s, 'VOLTAGE');
  const ENERGY = hmccuMeasurement(s, 'ENERGY_COUNTER');

  if (POWER && !accessory.mappings[CustomUUIDs.Power]) {
    accessory.mappings[CustomUUIDs.Power] = { name: 'Power', reading: POWER, format: 'FLOAT', factor: 1 };
  }
  if (CURRENT && !accessory.mappings[CustomUUIDs.Current]) {
    accessory.mappings[CustomUUIDs.Current] = { name: 'Current', reading: CURRENT, format: 'FLOAT', factor: 0.001 };
  }
  if (VOLTAGE && !accessory.mappings[CustomUUIDs.Voltage]) {
    accessory.mappings[CustomUUIDs.Voltage] = { name: 'Voltage', reading: VOLTAGE, format: 'FLOAT', factor: 1 };
  }
  if (ENERGY && !accessory.mappings[CustomUUIDs.Energy]) {
    accessory.mappings[CustomUUIDs.Energy] = { name: 'Energy', reading: ENERGY, format: 'FLOAT', factor: 0.001 };
  }

  // motion and presence detectors report brightness as their own light sensor service. it comes
  // last: a mapping without a service of its own lands on the service named before it, so the
  // battery and the power above would end up on the light sensor.
  if (LUX && (type === 'motion' || type === 'presence')) {
    accessory.mappings['LightSensor#CurrentAmbientLightLevel'] = { reading: LUX, minValue: 0 };
  }

  log.info(
    s.Internals.NAME +
      ' (' +
      (ccutype || '?') +
      '/' +
      (ccurole || '?') +
      ') mapped as HMCCU ' +
      type +
      (LEVEL ? '; LEVEL=' + levelShown(s, sets, LEVEL, levelFactor) : '') +
      (STATE && type !== 'garage' ? '; STATE=' + STATE : '') +
      (DOOR && type === 'garage' ? '; DOOR_STATE=' + DOOR : '') +
      (LOCK && type === 'lock' ? '; LOCK_STATE=' + LOCK : '') +
      (SETPOINT ? '; setpoint=' + SETPOINT : ''),
  );

  return true;
}
