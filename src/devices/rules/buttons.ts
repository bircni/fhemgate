// remote controls. HomeKit has a service for each button, and is told of every press.
import type { Mapping } from '../../mapping/types.ts';
import type { Rule } from '../detect.ts';
import { isMappedByUser } from '../inspect.ts';
import type { Jsonlist2Device } from '../types.ts';

/** what HomeKit calls the ways to press a button, and their numbers */
const press = { SINGLE_PRESS: 0, DOUBLE_PRESS: 1, LONG_PRESS: 2 } as const;
type Press = keyof typeof press;

/** what the numbers in the state stand for: a button, and the way it was pressed */
type Events = Record<string, [button: number, press: Press] | undefined>;

/** the Hue Tap, which has no batteries and no long press */
const tap: Events = { 34: [1, 'SINGLE_PRESS'], 16: [2, 'SINGLE_PRESS'], 17: [3, 'SINGLE_PRESS'], 18: [4, 'SINGLE_PRESS'] };

/** a Friends of Hue switch at a hue bridge. deCONZ gives it the usual numbers. */
const friendsOfHue: Events = {
  20: [1, 'SINGLE_PRESS'],
  16: [1, 'LONG_PRESS'],
  21: [2, 'SINGLE_PRESS'],
  17: [2, 'LONG_PRESS'],
  23: [3, 'SINGLE_PRESS'],
  19: [3, 'LONG_PRESS'],
  22: [4, 'SINGLE_PRESS'],
  18: [4, 'LONG_PRESS'],
};

/** the models with numbers of their own */
const eventsOf: Record<string, Events | undefined> = { ZGPSWITCH: tap, FOHSWITCH: friendsOfHue };

/**
 * All other remotes send the number of the button and what happened to it: `2002` is the second
 * button, released after a short press. A long press counts once it is over, as a hue bridge
 * repeats `2001` for as long as it lasts.
 */
const happened: Record<string, Press | undefined> = { '002': 'SINGLE_PRESS', '003': 'LONG_PRESS', '004': 'DOUBLE_PRESS' };

/** the wall switches of Aqara, and the middle button of the TRADFRI remote, report a long press but not that it is over */
const holdsWithoutRelease = (model: string, button: number): boolean =>
  /^lumi\.remote\.b(18|28)6acn/.test(model) || (button === 1 && model.startsWith('TRADFRI remote control'));

/** the buttons of the remotes deCONZ knows, by their model. a hue bridge says itself how many there are. */
const buttonsOf: [model: RegExp, buttons: number][] = [
  [/^(RWL02[012]|ZGPSWITCH|Remote Control N2|Lighting Switch|LEGRANDZGPSCENESWITCH|lumi\.remote\.b486opcn01|Switch.*LIGHTIFY)/, 4],
  [/^(RDM001|RODRET|SOMRIG|TRADFRI on\/off switch|TRADFRI open\/close remote|lumi\.remote\.b286opcn01)/, 2],
  [/^(lumi\.remote\.b286acn|lumi\.sensor_86sw2)/, 3],
  [/^TRADFRI remote control/, 5],
  // the last two of a Friends of Hue switch are two of its four buttons pressed together
  [/^(lumi\.remote\.b686opcn01|FOHSWITCH)/, 6],
];

/** the number of buttons, one if nothing says how many there are */
function numberOfButtons(s: Jsonlist2Device, model: string): number {
  return Number(s.Internals.inputs) || (buttonsOf.find(([pattern]) => pattern.test(model))?.[1] ?? 1);
}

/** the press of the button the state of the remote stands for. undefined for another button, and for what is no press. */
function pressed(button: number, model: string, state: string): number | undefined {
  const event = eventsOf[model]?.[state];
  if (event) {
    return event[0] === button ? press[event[1]] : undefined;
  }

  const [, number, what] = /^(\d+)(\d{3})$/.exec(state) ?? [];
  if (Number(number) !== button || what === undefined) {
    return undefined;
  }
  const kind = what === '001' && holdsWithoutRelease(model, button) ? 'LONG_PRESS' : happened[what];
  return kind && press[kind];
}

/** the switches of a hue bridge or deCONZ: `ZLLSwitch`, `ZGPSwitch`, `ZHASwitch` */
export const hueButtons: Rule = ({ s, target, genericType }) => {
  const type = s.Internals.type ?? '';
  const model = s.Internals.modelid ?? s.Attributes.model ?? '';
  // the cube of Aqara is a switch by its type, and has sides instead of buttons
  if (s.Internals.TYPE !== 'HUEDevice' || !/^(ZLL|ZGP|ZHA)Switch$/.test(type) || /cube/.test(model)) {
    return false;
  }
  if ((genericType !== undefined && genericType !== 'StatelessProgrammableSwitch') || isMappedByUser(s, 'ProgrammableSwitchEvent')) {
    return false;
  }

  // only the remotes with a battery tell a double press, and the Hue Tap only that it was pressed
  const valid: Press[] = ['SINGLE_PRESS'];
  if (type === 'ZHASwitch') {
    valid.push('DOUBLE_PRESS');
  }
  if (model !== 'ZGPSWITCH') {
    valid.push('LONG_PRESS');
  }

  const count = numberOfButtons(s, model);
  const buttons = Array.from({ length: count }, (_, i) => i + 1);
  // a single button needs nothing to tell it from others
  const named = (button: number): Mapping => (count > 1 ? { subtype: `button ${button}` } : {});

  target.service_name ??= 'StatelessProgrammableSwitch';
  target.mappings.ProgrammableSwitchEvent = buttons.map((button) =>
    Object.assign(named(button), { reading: 'state', valid, reading2homekit: pressed.bind(null, button, model) }),
  );
  if (count > 1) {
    target.mappings.ServiceLabelIndex = buttons.map((button) => Object.assign(named(button), { default: button }));
    // HomeKit wants to know that the buttons are numbered, and not marked with dots
    target.mappings['ServiceLabel#ServiceLabelNamespace'] = { default: 'ARABIC_NUMERALS' };
  }
  return true;
};
