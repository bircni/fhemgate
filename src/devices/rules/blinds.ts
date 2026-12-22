// blinds, windows and garage doors: things that open and close
import type { Mapping } from '../../mapping/types.ts';
import { looselyEqual } from '../../util/loose.ts';
import type { DetectionTarget, Rule } from '../detect.ts';
import { hasSet, isMappedByUser, setListCommands } from '../inspect.ts';
import type { Jsonlist2Device } from '../types.ts';
import { shellyChannels } from './shelly.ts';

/** which way a blind is moving, from the reading its module reports that in */
export const positionState: Rule = ({ s, target }) => {
  if (s.Readings.motor) {
    target.mappings.PositionState = { reading: 'motor', values: ['/^up/:INCREASING', '/^down/:DECREASING', '/.*/:STOPPED'] };
  }

  if (s.Readings.moving) {
    target.mappings.PositionState = { reading: 'moving', values: ['/^(up|UP)/:INCREASING', '/^(down|DOWN)/:DECREASING', '/.*/:STOPPED'] };
  }

  if (s.Readings.direction) {
    target.mappings.PositionState = { reading: 'direction', values: ['/^opening/:INCREASING', '/^closing/:DECREASING', '/.*/:STOPPED'] };
  }
  return false;
};

/**
 * a blind or window whose module reports no movement stands still. without this its position
 * state keeps the initial value of HAP, which tells HomeKit it is closing.
 */
function stoppedWithoutMovement(target: DetectionTarget): void {
  if (!target.mappings.PositionState) {
    target.mappings.PositionState = { default: 'STOPPED' };
  }
}

export const doorState: Rule = ({ s, target }) => {
  if (!s.Readings.doorState) {
    return false;
  }

  target.mappings.CurrentDoorState = {
    reading: 'doorState',
    values: ['/^opening/:OPENING', '/^closing/:CLOSING', '/^open/:OPEN', '/^closed/:CLOSED', '/.*/:STOPPED'],
  };
  return true;
};

/**
 * genericDeviceType garage: the two commands of the setList open and close the door. A door
 * without such a setList follows the reading of its door state, and is moved with `set open` and
 * `set close` where the device has them, else with `set on` and `set off`, else not at all.
 */
export const garage: Rule = ({ s, target, genericType, isHMCCU }) => {
  // the HMCCU rule has mapped the door from its DOOR_STATE already
  if (isHMCCU && target.service_name === 'garage') {
    return true;
  }
  if (genericType !== 'garage') {
    return false;
  }

  target.service_name = 'garage';
  let parts = setListCommands(s);
  // a device that could have a setList but has none is given `on off`, for the rules that follow as well
  if (s.PossibleAttrs.match(/(^| )setList\b/) && !s.Attributes.setList) {
    s.Attributes.setList = 'on off';
    parts = ['on', 'off'];
  }
  if (parts.length === 2) {
    const [open, closed] = parts as [string, string];
    target.mappings.CurrentDoorState = { reading: 'state', values: [open + ':OPEN', closed + ':CLOSED'] };
    target.mappings.TargetDoorState = {
      reading: 'state',
      values: [open + ':OPEN', closed + ':CLOSED'],
      cmds: ['OPEN:' + open, 'CLOSED:' + closed],
    };
    return true;
  }

  // without a doorState reading the state says where the door is, in the words it is set with
  if (!target.mappings.CurrentDoorState) {
    target.mappings.CurrentDoorState = {
      reading: 'state',
      values: ['/^opening/:OPENING', '/^closing/:CLOSING', '/^(open|on)/:OPEN', '/^(clos|off)/:CLOSED', '/.*/:STOPPED'],
    };
  }
  // the door is on its way to where it is going: a door that is not open or opening is to be closed
  const targetDoorState: Mapping = { reading: (target.mappings.CurrentDoorState as Mapping).reading, values: ['/^(open|on)/:OPEN', '/.*/:CLOSED'] };
  if (s.PossibleSets.match(/(^| )open\b/) && s.PossibleSets.match(/(^| )close\b/)) {
    targetDoorState.cmds = ['OPEN:open', 'CLOSED:close'];
  } else if (s.PossibleSets.match(/(^| )on\b/) && s.PossibleSets.match(/(^| )off\b/)) {
    targetDoorState.cmds = ['OPEN:on', 'CLOSED:off'];
  }
  // a door the device has no command for only follows it. that is settled in reviseMappings, as
  // the homebridgeMapping attribute may still give it one
  target.mappings.TargetDoorState = targetDoorState;
  return true;
};

/** the modules whose devices with a position command are roller shutters */
const shutterModules = new Set(['DUOFERN', 'SOMFY', 'Siro']);

/** the modules that say in the state which way a blind is driving */
const drivingModules = new Set(['Shelly', 'ROLLO']);

/** the pairs of commands that open and close a blind, in the words of the different modules */
const moves = [
  ['open', 'close'],
  ['open', 'closed'],
  ['opens', 'closes'],
  ['up', 'down'],
] as const;

/** the reading and the command of the position of a blind. inverted if the module counts how far it is closed. */
interface Position {
  reading: string;
  cmd: string;
  inverted: boolean;
  /** what the reading says and the command takes, where that is not just the number */
  conversion?: Pick<Mapping, 'reading2homekit' | 'homekit2reading'>;
}

/** whether the homebridgeMapping says how the position is read or set */
const isPositionMapped = (s: Jsonlist2Device): boolean => isMappedByUser(s, 'CurrentPosition') || isMappedByUser(s, 'TargetPosition');

/** ZWave counts from 0 to 99, and has `on` and `off` for the ends in the state */
function zwavePosition(level: string | undefined): number | undefined {
  const position = level === 'on' ? 99 : level === 'off' ? 0 : parseInt(level ?? '');
  return isNaN(position) ? undefined : position >= 99 ? 100 : position;
}

const percent2zwave = (percent: number): number => Math.min(percent, 99);

/** the blind and the slats of a Fibaro roller shutter in its venetian blind mode: `Blind 50 Slat 30` */
const fibaro = /^Blind (\d+) Slat (\d+)/;

const isFibaroVenetian = (s: Jsonlist2Device): boolean =>
  s.Internals.TYPE === 'ZWave' && hasSet(s, 'positionBlinds') && fibaro.test(s.Readings.position?.Value ?? '');

/** the slats of a Fibaro roller shutter, closed at 0 and at -90 degrees in HomeKit, as those of a HMCCU blind are */
function mapFibaroSlats(s: Jsonlist2Device, target: DetectionTarget): void {
  if (!isFibaroVenetian(s) || !hasSet(s, 'positionSlat') || isMappedByUser(s, 'CurrentHorizontalTiltAngle') || isMappedByUser(s, 'TargetHorizontalTiltAngle')) {
    return;
  }

  const reading2homekit = (orig: string): number | undefined => {
    const slat = zwavePosition(fibaro.exec(orig)?.[2]);
    return slat === undefined ? undefined : Math.round(slat * 1.8 - 90);
  };
  const homekit2reading = (angle: number): number => percent2zwave(Math.round((angle + 90) / 1.8));
  target.mappings.CurrentHorizontalTiltAngle = { reading: 'position', reading2homekit };
  target.mappings.TargetHorizontalTiltAngle = { reading: 'position', cmd: 'positionSlat', delay: true, reading2homekit, homekit2reading };
}

/** where the module of a blind keeps its position, undefined if it can only be opened and closed */
function positionOf(s: Jsonlist2Device): Position | undefined {
  const type = s.Internals.TYPE;
  // a homebridgeMapping for the position may turn it round already, in ways that can not be seen here,
  // like a function. it was written for a position that was not inverted, and turning it again would undo it.
  const mapped = isPositionMapped(s);
  if (type === 'tahoma' && s.Readings.ClosureState && hasSet(s, 'dim')) {
    return { reading: 'ClosureState', cmd: 'dim', inverted: !mapped && !Number(s.Attributes.levelInvert ?? 0) };
  }

  // a ZWave blind is a dimmer to fhem. the position a Fibaro reports beside it also has the slats
  if (type === 'ZWave' && !mapped && hasSet(s, 'dim')) {
    const venetian = isFibaroVenetian(s);
    const read = (orig: string) => zwavePosition(venetian ? fibaro.exec(orig)?.[1] : orig.replace(/^dim /, ''));
    const conversion = { reading2homekit: read, homekit2reading: percent2zwave };
    return { reading: venetian ? 'position' : 'state', cmd: venetian ? 'positionBlinds' : 'dim', inverted: false, conversion };
  }

  if (s.PossibleSets.match(/(^| )position\b/)) {
    if (type === 'SOMFY') {
      return { reading: 'position', cmd: 'pos', inverted: s.Attributes.positionInverse !== '1' };
    }
    return { reading: 'position', cmd: 'position', inverted: type === 'DUOFERN' || (!mapped && (type === 'EnOcean' || type === 'Siro')) };
  }

  if (s.PossibleSets.match(/(^| )pct\b/)) {
    let inverted = Boolean(s.Attributes.param?.match(/levelInverse/i));
    if (type === 'Shelly') {
      inverted = !mapped && s.Attributes.pct100 === 'closed';
    } else if (type === 'ROLLO') {
      inverted = !mapped && s.Attributes.rl_type !== 'HomeKit';
    }
    return { reading: 'pct', cmd: 'pct', inverted };
  }

  return undefined;
}

/**
 * Whether the commands of the device are those of a blind: it is opened, closed, stopped and set
 * to a position. A dimmer has `stop` and `pct` as well, but nothing to open.
 */
function isBlind(s: Jsonlist2Device): boolean {
  if ((shutterModules.has(s.Internals.TYPE) && hasSet(s, 'position')) || isFibaroVenetian(s)) {
    return true;
  }
  const opens = moves.some(([open, close]) => open !== 'up' && hasSet(s, open) && hasSet(s, close));
  return opens && hasSet(s, 'stop') && positionOf(s) !== undefined;
}

/** stops the blind when HomeKit sets the characteristic. HomeKit never sets it to false, and nothing is sent if it does. */
function holdPosition2stop(_mapping: Mapping, hold: unknown): number | undefined {
  return hold ? 1 : undefined;
}

export const blind: Rule = ({ s, target, genericType, isHMCCU }) => {
  // a device with the commands of a blind is one without being told so, unless the user says what else it is
  const recognised = genericType === undefined && isBlind(s);
  // the HMCCU rule recognises a blind from its ccurole or ccutype and does not need the user to say so
  const hmccuBlind = isHMCCU && target.service_name === 'blind';
  if (
    !(recognised && !isHMCCU) &&
    !hmccuBlind &&
    genericType !== 'blind' &&
    s.Internals.type !== 'blind' &&
    s.Attributes.subType !== 'blind' &&
    s.Attributes.subType !== 'blindActuator'
  ) {
    return false;
  }

  if (!isHMCCU && !target.mappings.PositionState && drivingModules.has(s.Internals.TYPE)) {
    target.mappings.PositionState = { reading: 'state', values: ['/^drive-up/:INCREASING', '/^drive-down/:DECREASING', '/.*/:STOPPED'] };
  }

  // the HMCCU rule has mapped the position from the LEVEL datapoint already, a HMCCU blind only gets its stop here
  let channels: string[] = [];
  if (!isHMCCU) {
    // the 'set pct' rule already claimed the service as a light. that guess only wins when
    // the user did not ask for a specific type, otherwise a blindActuator ends up exposed as
    // a Lightbulb instead of a WindowCovering.
    if (!target.service_name || genericType === undefined) {
      target.service_name = 'blind';
    }
    delete target.mappings.Brightness;

    // a Shelly can drive two blinds, with the position of each in a reading of its own
    if (s.Internals.TYPE === 'Shelly' && !s.Readings.pct && !isPositionMapped(s)) {
      channels = shellyChannels(s, 'pct');
    }
    mapPosition(s, target, channels);
  }
  if (!channels.length) {
    stoppedWithoutMovement(target);
  }

  // HomeKit sets HoldPosition to stop a blind where it is. it has no reading to follow.
  if (s.PossibleSets.match(/(^| )stop\b/)) {
    target.mappings.HoldPosition = channels.length ? channels.map((channel) => holdPosition(`stop ${channel}`, blindName(channel))) : holdPosition('stop');
  }
  return true;
};

function holdPosition(cmdOn: string, subtype?: string): Mapping {
  const mapping: Mapping = { cmdOn, default: false, ...(subtype === undefined ? {} : { subtype }) };
  mapping.homekit2reading = holdPosition2stop.bind(null, mapping);
  return mapping;
}

/** what HomeKit calls one of several blinds of a device */
const blindName = (channel: string): string => `blind ${channel}`;

/** the position of a blind, from `position` where it is set with that, else from `pct` */
function mapPosition(s: Jsonlist2Device, target: DetectionTarget, channels: string[]): void {
  const position = positionOf(s);
  if (position === undefined && mapMoves(s, target)) {
    return;
  }

  const { reading, cmd, inverted, conversion } = position ?? { reading: 'pct', cmd: 'pct', inverted: false };
  const invert = inverted ? { invert: true } : {};
  if (channels.length) {
    target.mappings.CurrentPosition = channels.map((channel) => ({ reading: `${reading}_${channel}`, subtype: blindName(channel), ...invert }));
    target.mappings.TargetPosition = channels.map((channel) => ({
      reading: `${reading}_${channel}`,
      subtype: blindName(channel),
      cmd,
      cmdSuffix: channel,
      delay: true,
      ...invert,
    }));
    target.mappings.PositionState = channels.map((channel) => ({ default: 'STOPPED', subtype: blindName(channel) }));
    return;
  }

  target.mappings.CurrentPosition = { reading, ...invert };
  target.mappings.TargetPosition = { reading, cmd, delay: true, ...invert };
  if (conversion) {
    target.mappings.CurrentPosition.reading2homekit = conversion.reading2homekit;
    Object.assign(target.mappings.TargetPosition, conversion);
  }
  mapFibaroSlats(s, target);
}

/**
 * A blind that is only opened and closed: the half of the slider that is chosen says which. Its
 * state is open, closed, or halfway where it was stopped. A homebridgeMapping for the position
 * says how such a blind is moved, and the commands found here would take the place of its own.
 */
function mapMoves(s: Jsonlist2Device, target: DetectionTarget): boolean {
  const move = moves.find(([open, close]) => hasSet(s, open) && hasSet(s, close));
  if (!move || !s.Readings.state || isPositionMapped(s)) {
    return false;
  }

  const [open, close] = move;
  const values = ['/^(open|up|OPEN|UP)/:100', '/^(clos|down|CLOS|DOWN)/:0', '/^(stop|STOP)/:50'];
  target.mappings.CurrentPosition = { reading: 'state', values };
  target.mappings.TargetPosition = { reading: 'state', values, cmds: [`/^[1-4]?[0-9]$/:${close}`, `/.*/:${open}`], delay: true };
  return true;
}

/**
 * genericDeviceType window. A window has no brightness, whatever the command it is set with made
 * the dimmer rules think. One that is set with `set pct` is opened that far, like a blind.
 */
export const window: Rule = ({ s, target, genericType }) => {
  if (genericType !== 'window') {
    return false;
  }

  delete target.mappings.Brightness;
  stoppedWithoutMovement(target);

  if (!s.PossibleSets.match(/(^| )pct\b/)) {
    return false;
  }

  target.mappings.CurrentPosition = { reading: 'pct' };
  target.mappings.TargetPosition = { reading: 'pct', cmd: 'pct', delay: true };
  return true;
};

/** the HomeMatic window drive: the state is the opening in percent, or `locked` */
export const hmSecWin: Rule = ({ s, target }) => {
  if (s.Attributes.model !== 'HM-SEC-WIN') {
    return false;
  }

  if (!target.service_name) {
    target.service_name = 'window';
  }
  const currentPosition: Mapping = { reading: 'state' };
  const targetPosition: Mapping = { reading: 'state', cmd: ' ', delay: true };
  target.mappings.CurrentPosition = currentPosition;
  target.mappings.TargetPosition = targetPosition;
  stoppedWithoutMovement(target);

  currentPosition.reading2homekit = winState2position.bind(null, currentPosition);
  targetPosition.reading2homekit = winState2position.bind(null, targetPosition);
  targetPosition.homekit2reading = position2winCommand.bind(null, targetPosition);
  return true;
};

function winState2position(_mapping: Mapping, orig: string): number {
  const match = orig.match(/^(\d+)/);
  if (match) {
    return parseInt(match[1] as string);
  } else if (orig === 'locked') {
    return 0;
  }

  return 50;
}

function position2winCommand(_mapping: Mapping, orig: unknown): unknown {
  if (looselyEqual(orig, 0)) {
    return 'lock';
  }
  return orig;
}
