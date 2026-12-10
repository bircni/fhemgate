// blinds, windows and garage doors: things that open and close
import type { Mapping } from '../../mapping/types.ts';
import { looselyEqual } from '../../util/loose.ts';
import type { DetectionTarget, Rule } from '../detect.ts';
import type { Jsonlist2Device } from '../types.ts';

/** which way a blind is moving, from the reading its module reports that in */
export const positionState: Rule = ({ s, target }) => {
  if (s.Readings.motor) {
    target.mappings.PositionState = { reading: 'motor', values: ['/^up/:INCREASING', '/^down/:DECREASING', '/.*/:STOPPED'] };
  }

  if (s.Readings.moving) {
    target.mappings.PositionState = { reading: 'moving', values: ['/^up/:INCREASING', '/^down/:DECREASING', '/.*/:STOPPED'] };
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
  // a device that could have a setList but has none is given `on off`, for the rules that follow as well
  if (s.PossibleAttrs.match(/(^| )setList\b/) && !s.Attributes.setList) {
    s.Attributes.setList = 'on off';
  }
  // an entry may carry its FHEMWEB widget (`open:noArg`), which is no part of the command
  const parts = s.Attributes.setList?.split(' ').map((p) => p.split(':')[0] as string);
  if (parts?.length === 2) {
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
const shutterModules = new Set(['DUOFERN', 'SOMFY']);

/** stops the blind when HomeKit sets the characteristic. HomeKit never sets it to false, and nothing is sent if it does. */
function holdPosition2stop(_mapping: Mapping, hold: unknown): number | undefined {
  return hold ? 1 : undefined;
}

export const blind: Rule = ({ s, target, genericType, isHMCCU }) => {
  // a DUOFERN or SOMFY device that is set to a position is a blind without being told so, unless the user says what else it is
  const shutter = genericType === undefined && shutterModules.has(s.Internals.TYPE) && /(^| )position\b/.test(s.PossibleSets);
  // the HMCCU rule recognises a blind from its ccurole or ccutype and does not need the user to say so
  const hmccuBlind = isHMCCU && target.service_name === 'blind';
  if (
    !shutter &&
    !hmccuBlind &&
    genericType !== 'blind' &&
    s.Internals.type !== 'blind' &&
    s.Attributes.subType !== 'blind' &&
    s.Attributes.subType !== 'blindActuator'
  ) {
    return false;
  }

  // the HMCCU rule has mapped the position from the LEVEL datapoint already, a HMCCU blind only gets its stop here
  if (!isHMCCU) {
    mapPosition(s, target, genericType);
  }
  stoppedWithoutMovement(target);

  // HomeKit sets HoldPosition to stop a blind where it is. it has no reading to follow.
  if (s.PossibleSets.match(/(^| )stop\b/)) {
    const holdPosition: Mapping = { cmdOn: 'stop', default: false };
    holdPosition.homekit2reading = holdPosition2stop.bind(null, holdPosition);
    target.mappings.HoldPosition = holdPosition;
  }
  return true;
};

/** the position of a blind, from `position` where it is set with that, else from `pct` */
function mapPosition(s: Jsonlist2Device, target: DetectionTarget, genericType: string | undefined): void {
  // the 'set pct' rule already claimed the service as a light. that guess only wins when
  // the user did not ask for a specific type, otherwise a blindActuator ends up exposed as
  // a Lightbulb instead of a WindowCovering.
  if (!target.service_name || (target.service_name === 'light' && genericType === undefined)) {
    target.service_name = 'blind';
  }
  delete target.mappings.Brightness;

  let currentPosition: Mapping;
  let targetPosition: Mapping;
  if (s.PossibleSets.match(/(^| )position\b/)) {
    currentPosition = { reading: 'position' };
    targetPosition = { reading: 'position', cmd: 'position', delay: true };
    if (s.Internals.TYPE === 'DUOFERN') {
      currentPosition.invert = true;
      targetPosition.invert = true;
    } else if (s.Internals.TYPE === 'SOMFY') {
      if (!s.Attributes.positionInverse || s.Attributes.positionInverse !== '1') {
        currentPosition.invert = true;
        targetPosition.invert = true;
      }
      targetPosition.cmd = 'pos';
    }
  } else {
    currentPosition = { reading: 'pct' };
    targetPosition = { reading: 'pct', cmd: 'pct', delay: true };
    if (s.Attributes.param?.match(/levelInverse/i)) {
      currentPosition.invert = true;
      targetPosition.invert = true;
    }
  }
  target.mappings.CurrentPosition = currentPosition;
  target.mappings.TargetPosition = targetPosition;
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
