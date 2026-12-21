// what a device measures of the power it switches, shown with the characteristics Eve knows
import { CustomUUIDs } from '../../accessory/customCharacteristics.ts';
import type { Mapping } from '../../mapping/types.ts';
import type { Jsonlist2Device } from '../types.ts';
import type { Rule } from '../detect.ts';
import { hmccuMeasurement } from './hmccu.ts';

/** the HomeMatic power meter plugs report milliampere and watt hours */
function isHomematicPowerMeter(s: Jsonlist2Device): boolean {
  const model = s.Attributes.model;
  return !!model && (model.toUpperCase() === 'HM-ES-PMSW1-PL' || model.toUpperCase() === 'HM-ES-PMSW1-PL-DN-R1');
}

// the reading voltage of a HMCCU device is the OPERATING_VOLTAGE hmccu renames. a device that
// measures the mains voltage shows its VOLTAGE datapoint instead.
export const voltage: Rule = ({ s, target }) => {
  const isHMCCU = s.Internals.TYPE === 'HMCCUCHN' || s.Internals.TYPE === 'HMCCUDEV';
  const reading = (isHMCCU && hmccuMeasurement(s, 'VOLTAGE')) || (s.Readings.voltage ? 'voltage' : undefined);
  if (!reading) {
    return false;
  }

  // no mains has a thousand volt: that is a battery in millivolt, as zigbee2mqtt reports it
  const millivolt = parseFloat(s.Readings[reading]?.Value ?? '') > 1000;
  target.mappings[CustomUUIDs.Voltage] = { name: 'Voltage', reading, format: 'FLOAT', factor: millivolt ? 0.001 : 1 };
  return true;
};

export const current: Rule = ({ s, target, isHMCCU }) => {
  if (!s.Readings.current || (isHMCCU && target.mappings[CustomUUIDs.Current])) {
    return false;
  }

  const mapping: Mapping = { name: 'Current', reading: 'current', format: 'FLOAT', factor: 1 };
  target.mappings[CustomUUIDs.Current] = mapping;
  // a bare current of a HMCCU device is its CURRENT datapoint, e.g. with ccureadingformat
  // datapointlc, and the ccu reports that in milliampere
  if (isHomematicPowerMeter(s) || s.Internals.TYPE === 'HMCCUCHN' || s.Internals.TYPE === 'HMCCUDEV') {
    mapping.factor = 0.001;
  }
  return true;
};

export const power: Rule = ({ s, target, isHMCCU }) => {
  if (!s.Readings.power || (isHMCCU && target.mappings[CustomUUIDs.Power])) {
    return false;
  }

  target.mappings[CustomUUIDs.Power] = { name: 'Power', reading: 'power', format: 'FLOAT', factor: 1 };
  return true;
};

export const energy: Rule = ({ s, target, isHMCCU }) => {
  if (!s.Readings.energy || (isHMCCU && target.mappings[CustomUUIDs.Energy])) {
    return false;
  }

  const mapping: Mapping = { name: 'Energy', reading: 'energy', format: 'FLOAT', factor: 1 };
  target.mappings[CustomUUIDs.Energy] = mapping;
  if (isHomematicPowerMeter(s)) {
    mapping.factor = 0.001;
  } else if (s.Readings.energy.Value.match(/ Wh/)) {
    mapping.factor = 0.001;
  } else if (s.Internals.TYPE === 'Shelly' && /^[\d.]+$/.test(s.Readings.energy.Value)) {
    // without its attribute showunits the module counts in watt hours, and does not say so
    mapping.factor = 0.001;
  }
  return true;
};
