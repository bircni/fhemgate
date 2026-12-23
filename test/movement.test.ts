// what HomeKit is told of a blind that moves. the Home app calls it opening or closing while its
// target differs from its position, and shows the position in percent when both are the same.
import type { Characteristic } from '@homebridge/hap-nodejs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FhemAccessory } from '../src/accessory/accessory.ts';
import { ARRIVES_WITHIN, SETS_OFF_WITHIN, TURNS_WITHIN } from '../src/accessory/movement.ts';
import { device, fixtureDevice } from './support/devices.ts';
import { characteristicOf, read, serviceOf } from './support/homekit.ts';
import { createWorld, hap } from './support/subject.ts';
import type { FhemDevice } from './support/types.ts';

const { CurrentPosition, TargetPosition, Brightness, On } = hap.Characteristic;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

/** what HomeKit writes, which HAP-NodeJS keeps as the value once the plugin took it */
async function set(characteristic: Characteristic, value: number | boolean): Promise<void> {
  await characteristic.handleSetRequest(value);
}

function blind(d: FhemDevice, subtype?: string) {
  const world = createWorld();
  const service = serviceOf(world.accessory(d).getServices(), 'WindowCovering', subtype);
  const [current, target] = [characteristicOf(service, CurrentPosition), characteristicOf(service, TargetPosition)];
  const name = d.Internals.NAME;
  return {
    /** the commands that move it. a read also asks fhem for the reading. */
    moves: () => world.sent.filter((command) => command.startsWith('set ')),
    set: (position: number) => set(target, position),
    reports: (reading: string, value: string) => {
      world.update(name + '-' + reading, value);
    },
    /** the position and the target HomeKit has, which are also what it reads */
    shows: () => {
      expect([read(current).value, read(target).value]).toEqual([current.value, target.value]);
      return [current.value, target.value];
    },
  };
}

describe('a HomeMatic blind, which reports that it moves', () => {
  const shutter = () => blind(fixtureDevice('hmccu/captured/hmip-broll-1'));

  it('has the target HomeKit gave it until it stops, whatever position it reports on the way', async () => {
    const { set: moveTo, reports, shows, moves } = shutter();
    expect(shows()).toEqual([100, 100]);

    await moveTo(0);
    expect(shows()).toEqual([100, 0]);
    vi.advanceTimersByTime(1000);
    expect(moves()).toEqual(['set hmip_broll_1 pct 0']);

    reports('3.ACTIVITY_STATE', 'DOWN');
    reports('pct', '58');
    expect(shows()).toEqual([58, 0]);

    // longer than it has to set off
    vi.advanceTimersByTime(SETS_OFF_WITHIN);
    reports('pct', '20');
    expect(shows()).toEqual([20, 0]);

    reports('pct', '0');
    reports('3.ACTIVITY_STATE', 'STABLE');
    expect(shows()).toEqual([0, 0]);
  });

  it('has it also when HomeKit moves it once more on the way, which is no new movement to report', async () => {
    const { set: moveTo, reports, shows } = shutter();
    await moveTo(0);
    reports('3.ACTIVITY_STATE', 'DOWN');
    vi.advanceTimersByTime(8000);

    await moveTo(0);
    vi.advanceTimersByTime(SETS_OFF_WITHIN + 1000);
    reports('pct', '30');
    expect(shows()).toEqual([30, 0]);
  });

  it('has the position as its target again when it is stopped on the way', async () => {
    const { set: moveTo, reports, shows } = shutter();
    await moveTo(0);
    reports('3.ACTIVITY_STATE', 'DOWN');
    vi.advanceTimersByTime(TURNS_WITHIN);

    reports('3.ACTIVITY_STATE', 'STABLE');
    reports('pct', '40');

    expect(shows()).toEqual([40, 40]);
  });

  it('keeps the new target when it is turned round, although it stops for a moment', async () => {
    const { set: moveTo, reports, shows } = shutter();
    await moveTo(0);
    reports('3.ACTIVITY_STATE', 'DOWN');
    vi.advanceTimersByTime(15_000);
    reports('pct', '58');

    await moveTo(80);
    vi.advanceTimersByTime(1500);
    reports('3.ACTIVITY_STATE', 'STABLE');
    expect(shows()).toEqual([58, 80]);
    reports('3.ACTIVITY_STATE', 'UP');
    vi.advanceTimersByTime(15_000);
    reports('pct', '70');
    expect(shows()).toEqual([70, 80]);

    reports('3.ACTIVITY_STATE', 'STABLE');
    reports('pct', '80');
    expect(shows()).toEqual([80, 80]);
  });

  it('is on the way to the end it moves towards when something else moves it, like a switch on the wall', () => {
    const { reports, shows } = shutter();

    reports('pct', '90');
    reports('3.ACTIVITY_STATE', 'DOWN');
    expect(shows()).toEqual([90, 0]);
    reports('pct', '30');
    expect(shows()).toEqual([30, 0]);
    reports('3.ACTIVITY_STATE', 'STABLE');
    expect(shows()).toEqual([30, 30]);

    reports('3.ACTIVITY_STATE', 'UP');
    expect(shows()).toEqual([30, 100]);
  });

  it('is where it reports to be when it does not set off, or its stop was missed', async () => {
    const { set: moveTo, reports, shows } = shutter();

    await moveTo(0);
    vi.advanceTimersByTime(SETS_OFF_WITHIN);
    expect(shows()).toEqual([100, 100]);

    await moveTo(0);
    reports('3.ACTIVITY_STATE', 'DOWN');
    reports('pct', '10');
    vi.advanceTimersByTime(ARRIVES_WITHIN);
    expect(shows()).toEqual([10, 10]);
  });
});

describe('a blind that reports only its position', () => {
  const awning = () =>
    blind(
      device({
        Internals: { NAME: 'awning' },
        Readings: { state: '100', pct: '100' },
        PossibleSets: 'pct:slider,0,1,100 stop:noArg',
        Attributes: { genericDeviceType: 'blind' },
      }),
    );

  it('has the target HomeKit gave it until it is there, give or take a little', async () => {
    const { set: moveTo, reports, shows } = awning();

    await moveTo(50);
    reports('pct', '80');
    expect(shows()).toEqual([80, 50]);
    reports('pct', '51');
    expect(shows()).toEqual([51, 51]);
    // moved by hand
    reports('pct', '20');
    expect(shows()).toEqual([20, 20]);
  });

  it('is where it reports to be when something else moves it past the target, or away from it', async () => {
    const { set: moveTo, reports, shows } = awning();

    await moveTo(60);
    reports('pct', '30');
    expect(shows()).toEqual([30, 30]);

    await moveTo(0);
    // it still moves the way it did before
    reports('pct', '33');
    expect(shows()).toEqual([33, 0]);
    reports('pct', '20');
    expect(shows()).toEqual([20, 0]);
    vi.advanceTimersByTime(TURNS_WITHIN);
    reports('pct', '45');
    expect(shows()).toEqual([45, 45]);
  });

  it('is where it reports to be when it never gets there', async () => {
    const { set: moveTo, reports, shows } = awning();

    await moveTo(0);
    reports('pct', '40');
    vi.advanceTimersByTime(ARRIVES_WITHIN);

    expect(shows()).toEqual([40, 40]);
  });
});

it('leaves a target alone that has a reading of its own', async () => {
  const {
    set: moveTo,
    reports,
    shows,
  } = blind(
    device({
      Internals: { NAME: 'roller' },
      Readings: { state: '100', pct: '100', goal: '100' },
      PossibleSets: 'pct:slider,0,1,100',
      Attributes: { genericDeviceType: 'blind', homebridgeMapping: 'CurrentPosition=pct TargetPosition=goal,cmd=pct' },
    }),
  );

  await moveTo(0);
  reports('goal', '30');
  expect(shows()).toEqual([100, 30]);
});

it('keeps the movements of two blinds of one device apart', async () => {
  const world = createWorld();
  const services = world.accessory(fixtureDevice('blind/shelly-two-rollers')).getServices();
  const rollers = services.filter((service) => service.UUID === hap.Service.WindowCovering.UUID);
  const targets = rollers.map((roller) => characteristicOf(roller, TargetPosition));
  const before = targets.map((target) => target.value);
  const moved = before[0] === 0 ? 100 : 0;

  await set(targets[0] as Characteristic, moved);
  world.update('shelly_two_rollers-pct_0', '50');

  expect(targets.map((target) => target.value)).toEqual([moved, before[1]]);
});

describe('a tap on a dimmed light', () => {
  function light(state: 'on' | 'off') {
    const world = createWorld();
    const pct = state === 'on' ? '60' : '0';
    const lamp = fixtureDevice('hmccu/captured/hmip-rgbw-1', (s) => {
      Object.assign(s.Readings, { state: { Value: pct }, pct: { Value: pct }, LEVEL: { Value: state === 'on' ? '60' : 'off' } });
    });
    const service = serviceOf(world.accessory(lamp).getServices(), 'Lightbulb');
    return { world, on: characteristicOf(service, On), brightness: characteristicOf(service, Brightness) };
  }

  it('switches it on without a wait, once', async () => {
    const { world, on, brightness } = light('off');

    // as the Home app does it for a light that is off
    await set(brightness, 100);
    await set(on, true);
    expect(world.sent).toEqual(['set hmip_rgbw_1 pct 100']);

    vi.advanceTimersByTime(5000);
    expect(world.sent).toEqual(['set hmip_rgbw_1 pct 100']);
  });

  it('that becomes a slide sends the first and the last brightness only', async () => {
    const { world, on, brightness } = light('off');

    for (const value of [10, 30, 50, 70]) {
      await set(brightness, value);
      await set(on, true);
      vi.advanceTimersByTime(300);
    }
    vi.advanceTimersByTime(1000);

    expect(world.sent).toEqual(['set hmip_rgbw_1 pct 10', 'set hmip_rgbw_1 pct 70']);
  });

  it('that is on already leaves the brightness its wait', async () => {
    const { world, on, brightness } = light('on');

    await set(brightness, 20);
    await set(on, true);
    expect(world.sent).toEqual([]);

    vi.advanceTimersByTime(1000);
    expect(world.sent).toEqual(['set hmip_rgbw_1 pct 20']);
  });
});

describe('a dimmed light that is switched on again right after it was switched off', () => {
  /** at 80 percent, with what fhem answers to a command. nothing is answered until then if it is none. */
  function light(answer: string | undefined, attributes: Record<string, string> = {}) {
    const world = createWorld({ respond: (cmd) => (cmd.startsWith('set ') ? answer : undefined) });
    const lamp = fixtureDevice('hmccu/captured/hmip-rgbw-1', (s) => {
      Object.assign(s.Readings, { state: { Value: '80' }, pct: { Value: '80' }, LEVEL: { Value: '80' } });
      Object.assign(s.Attributes, attributes);
    });
    const service = serviceOf(world.accessory(lamp).getServices(), 'Lightbulb');
    return { world, on: characteristicOf(service, On), brightness: characteristicOf(service, Brightness) };
  }

  it('is shown as bright as it gets, before it reports that', async () => {
    const { world, on, brightness } = light('');

    await set(on, false);
    expect(brightness.value).toBe(80);
    await set(on, true);

    expect(world.sent).toEqual(['set hmip_rgbw_1 off', 'set hmip_rgbw_1 on']);
    expect([on.value, brightness.value]).toEqual([true, 100]);
  });

  it('is shown as it was when fhem refuses the command', async () => {
    const { on, brightness } = light('HMCCUCHN: hmip_rgbw_1 Execution of CCU script or command failed');

    await set(on, false);
    await set(on, true);

    expect(brightness.value).toBe(80);
  });

  it('is shown as it was when its homebridgeMapping says how it is switched on', async () => {
    const { world, on, brightness } = light('', { homebridgeMapping: 'On=pct,cmdOn=pct+30' });

    await set(on, false);
    await set(on, true);

    expect(world.sent.at(-1)).toBe('set hmip_rgbw_1 pct 30');
    expect(brightness.value).toBe(80);
  });

  it('keeps the brightness HomeKit asks for meanwhile', async () => {
    const answers: (() => void)[] = [];
    const { world, on, brightness } = light(undefined);
    vi.spyOn(FhemAccessory.prototype, 'execute').mockImplementation((cmd, callback) => {
      world.sent.push(cmd);
      answers.push(() => callback?.(''));
    });

    await set(on, true);
    await set(brightness, 30);
    answers[0]?.();
    expect(brightness.value).toBe(30);

    vi.advanceTimersByTime(1000);
    expect(world.sent).toEqual(['set hmip_rgbw_1 on', 'set hmip_rgbw_1 pct 30']);
    answers[0]?.();
    expect(brightness.value).toBe(30);
  });
});
