// devices are defined, changed, renamed and deleted in fhem while homebridge runs, and HomeKit
// sees it without a restart. what fhem tells of it is what a real fhem has to prove.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DummyDevice } from './fhem.ts';
import { hapType } from './homebridge.ts';
import { eventually, notifying, servicesByName, startWorld, worldOf, type World } from './world.ts';

const lamp = (name: string, attributes: Record<string, string> = {}): DummyDevice => ({ name, setList: 'on off', readings: { state: 'on' }, attributes });

/** as homebridge published the devices when it started, and after they changed in fhem */
let before: World;
let after: World;

const logged = (pattern: RegExp) =>
  after.homebridge
    .output()
    .split('\n')
    .filter((line) => pattern.test(line));

beforeAll(async () => {
  before = await startWorld(
    [lamp('e2e_l_stays'), lamp('e2e_l_changes'), lamp('e2e_l_old'), lamp('e2e_l_goes'), lamp('e2e_l_elsewhere', { room: 'e2e_not_for_homekit' })],
    { room: 'e2e_live', publishes: 4 },
  );
  const { fhem, homebridge } = before;

  // all in one go: the plugin lists the devices once fhem is quiet, and then not again for a minute
  await fhem.define(lamp('e2e_l_new'));
  await fhem.setAttribute('e2e_l_changes', 'genericDeviceType', 'light');
  await fhem.rename('e2e_l_old', 'e2e_l_renamed');
  await fhem.remove('e2e_l_goes');
  await fhem.setAttribute('e2e_l_elsewhere', 'room', 'e2e_live');

  const accessories = await eventually(
    'homebridge to publish what changed in fhem',
    async () => {
      const now = await homebridge.accessories();
      const names = new Set(now.map((accessory) => accessory.name));
      return ['e2e_l_new', 'e2e_l_renamed', 'e2e_l_elsewhere'].every((name) => names.has(name)) ? now : undefined;
    },
    homebridge,
    60_000,
  );
  await homebridge.subscribe(notifying(accessories));
  after = worldOf(fhem, homebridge, accessories, (device) => device);
});

afterAll(async () => {
  await before.close();
});

describe('a device that changes in fhem while homebridge runs', () => {
  it('is published as fhem has it now', () => {
    expect(servicesByName(after.accessories)).toEqual({
      e2e_l_stays: [hapType.Switch],
      e2e_l_changes: [hapType.Lightbulb],
      e2e_l_renamed: [hapType.Switch],
      e2e_l_new: [hapType.Switch],
      e2e_l_elsewhere: [hapType.Switch],
      // HomeKit forgets the room and the scenes of an accessory that is gone, so it is kept for a while
      e2e_l_goes: [hapType.Switch],
    });
  });

  it.each([
    ['is new', 'e2e_l_new', 'Switch'],
    ['got an attribute', 'e2e_l_changes', 'Lightbulb'],
    ['got another name', 'e2e_l_renamed', 'Switch'],
    ['came into the filter', 'e2e_l_elsewhere', 'Switch'],
    ['stayed as it was', 'e2e_l_stays', 'Switch'],
  ] as const)('is followed and switched when it %s', async (_what, device, service) => {
    const on = after.named(device, service, 'On');
    await after.becomes(on, 1);

    await after.notifies(on, 0, () => after.fhem.change(device, 'state', 'off'));
    await after.homebridge.write(on, 1);
    await after.fhem.wasSet(device, 'on', 'state', 'on');
  });

  it.each([
    ['got an attribute', 'e2e_l_changes', 'e2e_l_changes'],
    ['got another name', 'e2e_l_old', 'e2e_l_renamed'],
    ['stayed as it was', 'e2e_l_stays', 'e2e_l_stays'],
  ])('is the same accessory for HomeKit when it %s', (_what, was, is) => {
    expect(after.accessory(is).aid).toBe(before.accessory(was).aid);
  });

  it('does not respond any more when it was deleted', async () => {
    expect(await after.homebridge.answer(after.named('e2e_l_goes', 'Switch', 'On'))).toMatchObject({ status: -70402 });
    expect(logged(/e2e-l-goes is no longer published by fhem/)).toHaveLength(1);
  });

  it('is named in the log, and the others are not', () => {
    expect(logged(/e2e_l_changes is (switch|light)$/)).toHaveLength(2);
    expect(logged(/e2e_l_new is switch$/)).toHaveLength(1);
    expect(logged(/e2e_l_stays is switch$/)).toHaveLength(1);
  });
});
