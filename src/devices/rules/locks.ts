// door locks. opening the door is a push button: TargetDoorState falls back to CLOSED half a second after it was set.
import type { Rule } from '../detect.ts';
import { hasSet } from '../inspect.ts';

/** the HomeMatic KeyMatic */
export const hmSecKey: Rule = ({ s, target }) => {
  if (!s.Attributes.model?.match(/^HM-SEC-KEY/)) {
    return false;
  }

  if (!target.service_name) {
    target.service_name = 'lock';
  }
  target.mappings.TargetDoorState = { reading: '', default: 'CLOSED', timeout: 500, cmds: ['OPEN:open'] };
  target.mappings.LockCurrentState = { reading: 'lock', values: ['/uncertain/:UNKNOWN', '/^locked/:SECURED', '/.*/:UNSECURED'] };
  target.mappings.LockTargetState = {
    reading: 'lock',
    values: ['/^locked/:SECURED', '/.*/:UNSECURED'],
    cmds: ['SECURED:lock', 'UNSECURED:unlock'],
  };
  return true;
};

/**
 * genericDeviceType lock, or a Nuki. A device with the commands `lock` and `unlock` is set with
 * them. Any other is set with `set lock locked` and `set lock unlocked`: a dummy puts the whole
 * command into its state, so after locking it reads `lock locked`.
 */
export const lock: Rule = ({ s, target, genericType, isHMCCU }) => {
  // the HMCCU rule has mapped the lock from its datapoints already
  if (isHMCCU && target.service_name === 'lock') {
    return true;
  }
  if (genericType !== 'lock' && (genericType !== undefined || s.Internals.TYPE !== 'NUKIDevice')) {
    return false;
  }
  target.service_name ??= 'lock';

  if (hasSet(s, 'lock') && hasSet(s, 'unlock')) {
    const secured = '/^(lock|LOCK)(ed|ED)?$/:SECURED';
    const open = ['open', 'unlatch'].find((command) => hasSet(s, command));
    if (open !== undefined) {
      target.mappings.TargetDoorState = { reading: '', default: 'CLOSED', timeout: 500, cmds: ['OPEN:' + open] };
    }
    target.mappings.LockCurrentState = { reading: 'state', values: ['/uncertain|uncalibrated|undefined/:UNKNOWN', secured, '/.*/:UNSECURED'] };
    target.mappings.LockTargetState = { reading: 'state', values: [secured, '/.*/:UNSECURED'], cmds: ['SECURED:lock', 'UNSECURED:unlock'] };
    return true;
  }

  target.mappings.TargetDoorState = { reading: '', default: 'CLOSED', timeout: 500, cmds: ['OPEN:open'] };
  target.mappings.LockCurrentState = { reading: 'state', values: ['/uncertain/:UNKNOWN', '/^(lock )?locked/:SECURED', '/.*/:UNSECURED'] };
  target.mappings.LockTargetState = {
    reading: 'state',
    values: ['/^(lock )?locked/:SECURED', '/.*/:UNSECURED'],
    cmds: ['SECURED:lock+locked', 'UNSECURED:lock+unlocked'],
  };
  return true;
};
