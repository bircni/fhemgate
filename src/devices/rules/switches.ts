// anything that can be switched and was not recognised as something more specific
import type { Mapping } from '../../mapping/types.ts';
import type { Rule } from '../detect.ts';
import { isMappedByUser, setListCommands } from '../inspect.ts';
import type { Jsonlist2Device } from '../types.ts';

/** `set on` and `set off` */
export const onOff: Rule = ({ s, target, isHMCCU }) => {
  if (isHMCCU || target.mappings.On || !s.PossibleSets.match(/(^| )on\b/) || !s.PossibleSets.match(/(^| )off\b/)) {
    return false;
  }

  if (!target.service_name) {
    target.service_name = 'switch';
  }
  const on: Mapping = { reading: 'state', valueOff: '/[oO][fF][fF]|A0|000000/', cmdOn: 'on', cmdOff: 'off' };
  target.mappings.On = on;
  if (!s.Readings.state) {
    delete on.reading;
  }
  return true;
};

// the services a setList of two commands switches. a sensor, like a dummy that stands for a
// contact with `setList open closed`, only shows its reading and gets no switch
export const switchedServices = new Set(['switch', 'Switch', 'light', 'Lightbulb', 'outlet', 'Outlet']);

/**
 * Whether the homebridgeMapping says what is switched. It does with an entry for On, and for a
 * device that is published as something else, like a television, whatever the entries are.
 */
export function isSwitchingMapped(s: Jsonlist2Device, service_name: string | undefined): boolean {
  return isMappedByUser(s, 'On') || (Boolean(s.Attributes.homebridgeMapping) && service_name !== undefined && !switchedServices.has(service_name));
}

/** a setList of exactly two commands: the first switches on, the second off */
export const setList: Rule = ({ s, target }) => {
  // the genericDeviceType only picks the service, a light or an outlet is switched all the same
  if (target.mappings.On || !s.Attributes.setList || (target.service_name !== undefined && !switchedServices.has(target.service_name))) {
    return false;
  }
  // the commands of a MQTT2_DEVICE are as often two sliders as they are two ends of a switch
  if (s.Internals.TYPE === 'MQTT2_DEVICE') {
    return false;
  }

  const parts = setListCommands(s);
  if (parts.length === 2) {
    const [first, second] = parts as [string, string];
    if (!target.service_name) {
      target.service_name = 'switch';
    }
    const on: Mapping = { reading: 'state', valueOn: first, cmdOn: first, cmdOff: second };
    target.mappings.On = on;
    if (!s.Readings.state) {
      delete on.reading;
    }
  }
  return true;
};
