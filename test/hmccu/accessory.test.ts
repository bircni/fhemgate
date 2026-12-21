// the mappings that survive the whole FHEMAccessory constructor, plus the CUL_HM devices
// the constructor already handled before HMCCU support was added
import { describe, expect, it } from 'vitest';
import { fixtureDevice } from '../support/devices.ts';
import { accessoryFor, check, command, device, errors } from '../support/ported.ts';
import { reading2homekit } from '../../src/mapping/toHomekit.ts';
import type { PreparedMapping } from '../../src/mapping/types.ts';
import { customUUIDs } from '../support/subject.ts';

describe('the mappings that survive the whole FHEMAccessory constructor, plus the CUL_HM devices', () => {
  it('HmIP-PS switch through the constructor', () => {
    const a = accessoryFor(
      device({
        Internals: { NAME: 'Plug', ccutype: 'HmIP-PS', ccurole: 'SWITCH_VIRTUAL_RECEIVER' },
        Readings: { '3.STATE': 'false', '0.LOW_BAT': '0' },
        PossibleSets: 'on:noArg off:noArg toggle:noArg datapoint',
      }),
    );
    check('service is switch', a.service_name === 'switch', a.service_name);
    check('On survives', !!a.mappings.On);
    check('informId is Plug-3.STATE', a.mappings.On.informId === 'Plug-3.STATE', a.mappings.On.informId);
    check('model taken from ccutype', a.model === 'HmIP-PS', a.model);
    expect(errors()).toEqual([]);
  });

  it('a lamp on a HmIP-FSM switch actuator, given genericDeviceType light, keeps its metering', () => {
    // the captured actuator has attr genericDeviceType light and no LEVEL to dim it
    const a = accessoryFor(fixtureDevice('hmccu/captured/hmip-fsm-1'));
    check('service is light', a.service_name === 'light', a.service_name);
    check('switched on and off like the switch', a.mappings.On?.cmdOn === 'on' && a.mappings.On?.cmdOff === 'off', a.mappings.On);
    check('no brightness', !a.mappings.Brightness);
    check('power mapped', a.mappings[customUUIDs.Power]?.reading === '5.POWER', a.mappings[customUUIDs.Power]?.reading);
    check('current mapped', a.mappings[customUUIDs.Current]?.reading === '5.CURRENT', a.mappings[customUUIDs.Current]?.reading);
    check('energy mapped', a.mappings[customUUIDs.Energy]?.reading === '5.ENERGY_COUNTER', a.mappings[customUUIDs.Energy]?.reading);
    expect(errors()).toEqual([]);
  });

  it('HmIP-BROLL blind through the constructor', () => {
    const a = accessoryFor(
      device({
        Internals: { NAME: 'Roll', ccutype: 'HmIP-BROLL', ccurole: 'SHUTTER_VIRTUAL_RECEIVER' },
        Readings: { '4.LEVEL': '35', '4.ACTIVITY_STATE': '3' },
        PossibleSets: 'on:noArg off:noArg pct:slider,0,1,100 up down stop datapoint',
      }),
    );
    check('service is blind', a.service_name === 'blind', a.service_name);
    check('current position survives', !!a.mappings.CurrentPosition);
    check('target position survives', !!a.mappings.TargetPosition);
    check('no stray On mapping', a.mappings.On === undefined);
    check('no stray brightness mapping', a.mappings.Brightness === undefined);
    check('position cached as 35', a.mappings.CurrentPosition.cached === 35, a.mappings.CurrentPosition.cached);
    expect(errors()).toEqual([]);
  });

  it('HmIP-BDT dimmer through the constructor', () => {
    const a = accessoryFor(
      device({
        Internals: { NAME: 'Dim', ccutype: 'HmIP-BDT', ccurole: 'DIMMER_VIRTUAL_RECEIVER' },
        Readings: { '4.LEVEL': '60' },
        PossibleSets: 'on:noArg off:noArg pct:slider,0,1,100 datapoint',
      }),
    );
    check('service is light', a.service_name === 'light', a.service_name);
    check('brightness cached as 60', a.mappings.Brightness.cached === 60, a.mappings.Brightness.cached);
    check('On reads LEVEL, not state', a.mappings.On.reading === '4.LEVEL', a.mappings.On.reading);
    expect(errors()).toEqual([]);
  });

  it('HmIP-eTRV-2 thermostat through the constructor', () => {
    const a = accessoryFor(
      device({
        Internals: { NAME: 'Valve', ccutype: 'HmIP-eTRV-2', ccurole: 'HEATING_CLIMATECONTROL_TRANSCEIVER' },
        Readings: { '1.SET_POINT_TEMPERATURE': '21.0', '1.ACTUAL_TEMPERATURE': '19.4', '1.LEVEL': '25', '1.SET_POINT_MODE': '0' },
        PossibleSets: 'desired-temp:slider,4.5,0.5,30.5 auto manu boost on off datapoint',
      }),
    );
    check('service is thermostat', a.service_name === 'thermostat', a.service_name);
    check('target temperature survives', !!a.mappings.TargetTemperature);
    check('target cached as 21', a.mappings.TargetTemperature.cached === 21, a.mappings.TargetTemperature.cached);
    check('current cached as 19.4', a.mappings.CurrentTemperature.cached === 19.4, a.mappings.CurrentTemperature.cached);
    check(
      'heating state not replaced by the static default',
      a.mappings.CurrentHeatingCoolingState.reading === '1.LEVEL',
      a.mappings.CurrentHeatingCoolingState,
    );
    check('open valve means heating', a.mappings.CurrentHeatingCoolingState.cached === 1, a.mappings.CurrentHeatingCoolingState.cached);
    expect(errors()).toEqual([]);
  });

  it('a thermostat whose set command carries arguments is still a thermostat', () => {
    const a = accessoryFor(
      device({
        Internals: { NAME: 'Valve2', ccutype: 'HmIP-eTRV', ccurole: 'HEATING_CLIMATECONTROL_TRANSCEIVER' },
        Readings: { '1.SET_POINT_TEMPERATURE': '18.0', '1.ACTUAL_TEMPERATURE': '17.0' },
        PossibleSets: 'datapoint config values',
      }),
    );
    check('service is thermostat', a.service_name === 'thermostat', a.service_name);
    check('target temperature not discarded', !!a.mappings.TargetTemperature, a.mappings.TargetTemperature);
    check(
      'cmd is datapoint 1.SET_POINT_TEMPERATURE',
      a.mappings.TargetTemperature && a.mappings.TargetTemperature.cmd === 'datapoint 1.SET_POINT_TEMPERATURE',
      a.mappings.TargetTemperature && a.mappings.TargetTemperature.cmd,
    );
    expect(errors()).toEqual([]);
  });

  it('HmIP-SWDO window contact through the constructor', () => {
    const a = accessoryFor(
      device({
        Internals: { NAME: 'Win', ccutype: 'HmIP-SWDO', ccurole: 'SHUTTER_CONTACT' },
        Readings: { '1.STATE': '0', '0.LOW_BAT': '0' },
        PossibleSets: 'datapoint config',
      }),
    );
    check('service is contact', a.service_name === 'contact', a.service_name);
    check('closed contact is CONTACT_DETECTED', a.mappings.ContactSensorState.cached === 0, a.mappings.ContactSensorState.cached);
    check('not exposed as a switch', a.mappings.On === undefined);
    expect(errors()).toEqual([]);

    const open = accessoryFor(
      device({
        Internals: { NAME: 'Win2', ccutype: 'HmIP-SWDO', ccurole: 'SHUTTER_CONTACT' },
        Readings: { '1.STATE': '1' },
        PossibleSets: 'datapoint',
      }),
    );
    check('open contact is CONTACT_NOT_DETECTED', open.mappings.ContactSensorState.cached === 1, open.mappings.ContactSensorState.cached);
  });

  it('HmIP-SMI motion detector through the constructor', () => {
    const a = accessoryFor(
      device({
        Internals: { NAME: 'Mot', ccutype: 'HmIP-SMI', ccurole: 'MOTIONDETECTOR_TRANSCEIVER' },
        Readings: { '1.MOTION': '1', '1.ILLUMINATION': '23' },
        PossibleSets: 'datapoint',
      }),
    );
    check('service is MotionSensor', a.service_name === 'MotionSensor', a.service_name);
    check('motion cached as true', a.mappings.MotionDetected.cached === true, a.mappings.MotionDetected.cached);
    check(
      'brightness cached as 23',
      a.mappings['LightSensor#CurrentAmbientLightLevel'].cached === 23,
      a.mappings['LightSensor#CurrentAmbientLightLevel'].cached,
    );
    expect(errors()).toEqual([]);
  });

  it('HmIP-SWSD smoke detector through the constructor', () => {
    const a = accessoryFor(
      device({
        Internals: { NAME: 'Smoke', ccutype: 'HmIP-SWSD', ccurole: 'SMOKE_DETECTOR' },
        Readings: { '1.SMOKE_DETECTOR_ALARM_STATUS': '0' },
        PossibleSets: 'datapoint',
      }),
    );
    check('service is SmokeSensor', a.service_name === 'SmokeSensor', a.service_name);
    check('idle is SMOKE_NOT_DETECTED', a.mappings.SmokeDetected.cached === 0, a.mappings.SmokeDetected.cached);

    const alarm = accessoryFor(
      device({
        Internals: { NAME: 'Smoke2', ccutype: 'HmIP-SWSD', ccurole: 'SMOKE_DETECTOR' },
        Readings: { '1.SMOKE_DETECTOR_ALARM_STATUS': '1' },
        PossibleSets: 'datapoint',
      }),
    );
    check('primary alarm is SMOKE_DETECTED', alarm.mappings.SmokeDetected.cached === 1, alarm.mappings.SmokeDetected.cached);
  });

  it.each([
    ['2', 0],
    ['INTRUSION_ALARM', 0],
    ['3', 1],
    ['SECONDARY_ALARM', 1],
  ])('HmIP-SWSD smoke detector alarm status %s is SmokeDetected %d', (status, expected) => {
    // the intrusion alarm is the detector sounding as the siren of the burglar alarm, not smoke
    const a = accessoryFor(
      device({
        Internals: { NAME: 'Smoke', ccutype: 'HmIP-SWSD', ccurole: 'SMOKE_DETECTOR' },
        Readings: { '1.SMOKE_DETECTOR_ALARM_STATUS': status },
        PossibleSets: 'datapoint',
      }),
    );
    expect(a.mappings.SmokeDetected.cached).toBe(expected);
  });

  it('CUL_HM devices are unaffected', () => {
    const sw = accessoryFor(
      device({
        Internals: { NAME: 'HmSwitch', TYPE: 'CUL_HM', DEF: 'ABCDEF' },
        Attributes: { model: 'HM-LC-SW1-PL2', subType: 'switch' },
        Readings: { state: 'off' },
        PossibleSets: 'on off toggle statusRequest',
      }),
    );
    check('switch still detected', sw.service_name === 'switch', sw.service_name);
    check('On still reads state', sw.mappings.On.reading === 'state', sw.mappings.On.reading);
    expect(errors()).toEqual([]);

    const th = accessoryFor(
      device({
        Internals: { NAME: 'HmTherm', TYPE: 'CUL_HM', DEF: 'ABCDE1' },
        Attributes: { model: 'HM-CC-RT-DN', subType: 'thermostat' },
        Readings: { 'desired-temp': '20.0', 'measured-temp': '19.0', actuator: '15' },
        PossibleSets: 'desired-temp:slider,4.5,0.5,30.5 on off statusRequest',
      }),
    );
    check('thermostat still detected', th.service_name === 'thermostat', th.service_name);
    check('target still reads desired-temp', th.mappings.TargetTemperature.reading === 'desired-temp', th.mappings.TargetTemperature.reading);
    check('heating state still defaults to HEAT', th.mappings.CurrentHeatingCoolingState.default === 1, th.mappings.CurrentHeatingCoolingState);
    expect(errors()).toEqual([]);

    // a blindActuator used to end up as a Lightbulb because the 'set pct' branch claimed the
    // service name first
    const bl = accessoryFor(
      device({
        Internals: { NAME: 'HmBlind', TYPE: 'CUL_HM', DEF: 'ABCDE2' },
        Attributes: { model: 'HM-LC-Bl1-FM', subType: 'blindActuator' },
        Readings: { state: '40', pct: '40' },
        PossibleSets: 'on off pct:slider,0,1,100 up down stop',
      }),
    );
    check('blindActuator is a blind, not a light', bl.service_name === 'blind', bl.service_name);
    check('current position reads pct', bl.mappings.CurrentPosition.reading === 'pct', bl.mappings.CurrentPosition.reading);
    check('target position reads pct', bl.mappings.TargetPosition.reading === 'pct', bl.mappings.TargetPosition.reading);
    check('brightness removed', bl.mappings.Brightness === undefined);
    expect(errors()).toEqual([]);

    // but an explicit genericDeviceType still wins
    const forced = accessoryFor(
      device({
        Internals: { NAME: 'HmBlind2', TYPE: 'CUL_HM', DEF: 'ABCDE3' },
        Attributes: { model: 'HM-LC-Bl1-FM', subType: 'blindActuator', genericDeviceType: 'light' },
        Readings: { state: '40', pct: '40' },
        PossibleSets: 'on off pct:slider,0,1,100 up down stop',
      }),
    );
    check('genericDeviceType light still wins', forced.service_name === 'light', forced.service_name);
  });

  it('homebridgeMapping still overrides everything', () => {
    const a = accessoryFor(
      device({
        Internals: { NAME: 'Override', ccutype: 'HmIP-PS', ccurole: 'SWITCH_VIRTUAL_RECEIVER' },
        Attributes: { homebridgeMapping: 'On=1.STATE,cmdOn=datapoint+1.STATE+true,cmdOff=datapoint+1.STATE+false' },
        Readings: { '3.STATE': 'false', '1.STATE': 'true' },
        PossibleSets: 'on off datapoint',
      }),
    );
    check('reading overridden', a.mappings.On.reading === '1.STATE', a.mappings.On.reading);
    check('cmdOn overridden', a.mappings.On.cmdOn === 'datapoint 1.STATE true', a.mappings.On.cmdOn);
  });

  it('genericDisplayType is used when genericDeviceType is absent', () => {
    const a = accessoryFor(
      device({
        Internals: { NAME: 'Disp', TYPE: 'dummy', DEF: '' },
        Attributes: { genericDisplayType: 'switch' },
        Readings: { state: 'off' },
        PossibleSets: 'on off',
      }),
    );
    check('service taken from genericDisplayType', a.service_name === 'switch', a.service_name);
  });

  /** the HomeKit value of the reading, as the mapping of the accessory converts it */
  const converted = (mapping: unknown, reading: string) => reading2homekit(mapping as PreparedMapping, reading);

  it('a HmIP-MOD-HO garage door is mapped from its DOOR_STATE without a homebridgeMapping', () => {
    const a = accessoryFor(
      fixtureDevice('hmccu/captured/hmip-mod-ho-1', (d) => {
        delete d.Attributes.homebridgeMapping;
        delete d.Attributes.genericDeviceType;
      }),
    );
    check('service is garage', a.service_name === 'garage', a.service_name);
    const current = a.mappings.CurrentDoorState;
    const target = a.mappings.TargetDoorState;
    check('reads DOOR_STATE', current?.reading === 'DOOR_STATE' && target?.reading === 'DOOR_STATE', current?.reading);
    command(a, 'TargetDoorState', 0, 'set hmip_mod_ho_1 open');
    command(a, 'TargetDoorState', 1, 'set hmip_mod_ho_1 close');
    check('no switch beside the door', !a.mappings.On);

    // CurrentDoorState: OPEN 0, CLOSED 1, STOPPED 4. TargetDoorState: OPEN 0, CLOSED 1
    expect(['CLOSED', 'OPEN', 'VENTILATION_POSITION', 'POSITION_UNKNOWN', '0', '1', '2', '3'].map((v) => converted(current, v))).toEqual([
      1, 0, 0, 4, 1, 0, 0, 4,
    ]);
    expect(['CLOSED', 'OPEN', 'VENTILATION_POSITION', 'POSITION_UNKNOWN'].map((v) => converted(target, v))).toEqual([1, 0, 0, undefined]);
    expect(errors()).toEqual([]);
  });

  it('a HmIP-MOD-HO garage door given genericDeviceType garage gets the same mapping', () => {
    const a = accessoryFor(fixtureDevice('hmccu/captured/hmip-mod-ho-1', (d) => delete d.Attributes.homebridgeMapping));
    check('service is garage', a.service_name === 'garage', a.service_name);
    check('target from DOOR_STATE', converted(a.mappings.TargetDoorState, 'POSITION_UNKNOWN') === undefined);
    check('stopped where the place is unknown', converted(a.mappings.CurrentDoorState, 'POSITION_UNKNOWN') === 4);
  });

  it('the values of a homebridgeMapping attribute take the place of the detected conversion', () => {
    // the captured door carries values for OPEN and CLOSED only
    const a = accessoryFor(fixtureDevice('hmccu/captured/hmip-mod-ho-1'));
    check('closed as the user says', converted(a.mappings.CurrentDoorState, 'CLOSED') === 1);
    check('nothing for a value the user left out', converted(a.mappings.CurrentDoorState, 'POSITION_UNKNOWN') === undefined);
  });

  it('a garage door without set open and close is moved through DOOR_COMMAND', () => {
    const a = accessoryFor(
      device({
        Internals: { NAME: 'Gate', ccutype: 'HmIP-MOD-HO', ccurole: 'DOOR_RECEIVER' },
        Readings: { '1.DOOR_STATE': 'CLOSED' },
        PossibleSets: 'datapoint',
      }),
    );
    check('service is garage', a.service_name === 'garage', a.service_name);
    command(a, 'TargetDoorState', 0, 'set Gate datapoint 1.DOOR_COMMAND 1');
    command(a, 'TargetDoorState', 1, 'set Gate datapoint 1.DOOR_COMMAND 3');
  });

  it('a HmIP weather station stays a thermometer and gets its brightness as a light sensor of its own', () => {
    const a = accessoryFor(fixtureDevice('hmccu/captured/hmip-swo-pr-1'));
    check('service is thermometer', a.service_name === 'thermometer', a.service_name);
    check('temperature is kept', !!a.mappings.CurrentTemperature);
    check('humidity is kept', !!a.mappings.CurrentRelativeHumidity);
    const light = a.mappings['LightSensor#CurrentAmbientLightLevel'];
    check('brightness read from ILLUMINATION', light?.reading === 'ILLUMINATION', light?.reading);
    check('brightness cached as 337.4', light?.cached === 337.4, light?.cached);
    // a mapping without a service of its own lands on the service named before it
    expect(Object.keys(a.mappings).at(-1)).toBe('LightSensor#CurrentAmbientLightLevel');
    expect(errors()).toEqual([]);
  });

  it('a HmIP weather station with nothing but its brightness is a light sensor', () => {
    const a = accessoryFor(
      device({
        Internals: { NAME: 'Sun', ccutype: 'HmIP-SWO-B', ccurolestate: 'WEATHER_TRANSMIT' },
        Readings: { '1.ILLUMINATION': '1200' },
        PossibleSets: 'datapoint',
      }),
    );
    check('service is LightSensor', a.service_name === 'LightSensor', a.service_name);
    check('brightness cached as 1200', a.mappings.CurrentAmbientLightLevel?.cached === 1200, a.mappings.CurrentAmbientLightLevel?.cached);
    check('no second light sensor', a.mappings['LightSensor#CurrentAmbientLightLevel'] === undefined);
  });
});
