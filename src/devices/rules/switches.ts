// anything that can be switched and was not recognised as something more specific
import type { Mapping } from '../../mapping/types.ts';
import type { Rule } from '../detect.ts';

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
const switchedServices = new Set(['switch', 'Switch', 'light', 'Lightbulb', 'outlet', 'Outlet']);

/** a setList of exactly two commands: the first switches on, the second off */
export const setList: Rule = ({ s, target }) => {
  // the genericDeviceType only picks the service, a light or an outlet is switched all the same
  if (target.mappings.On || !s.Attributes.setList || (target.service_name !== undefined && !switchedServices.has(target.service_name))) {
    return false;
  }

  // an entry may carry its FHEMWEB widget (`auf:noArg`, `state:on,off`), which is no part of the command
  const parts = s.Attributes.setList.split(' ').map((p) => p.split(':')[0] as string);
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
