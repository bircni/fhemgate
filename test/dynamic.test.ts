// the platform as homebridge runs it: homebridge restores the accessories it kept, tells the
// platform it is done, and the platform publishes what fhem lists. homebridge is played by a
// stand-in that records what it is asked to do.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as hap from '@homebridge/hap-nodejs';
import type { API, Logging } from 'homebridge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlatformAccessory } from '../node_modules/homebridge/dist/platformAccessory.js';
import { EveUUIDs } from '../src/accessory/customCharacteristics.ts';
import type { HistoryServiceClass } from '../src/accessory/history.ts';
import { CHANGES_PATIENCE, CHANGES_QUIET, LISTING_PAUSE } from '../src/fhem/changeTimer.ts';
import { FhemPlatform, MAX_BRIDGED_ACCESSORIES, REMOVAL_DELAY, type Plugin } from '../src/platform.ts';
import { CCU_ATTEMPTS, CCU_WAIT } from '../src/server.ts';
import { PluginState } from '../src/state/pluginState.ts';
import { device } from './support/devices.ts';
import { startFakeFhem, waitFor, type FakeFhem } from './support/fhemweb.ts';
import { createLog, type CapturedLog } from './support/log.ts';
import type { FhemDevice } from './support/types.ts';

// the devices fetched before homebridge publishes the bridge come from a process of its own, which
// waits for a fhem that would have to answer from this one. the tests hand it the lists instead,
// unless they want it to try.
const fetched = vi.hoisted(() => ({ lists: undefined as unknown[] | undefined }));
vi.mock('../src/fhem/fetchNow.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/fhem/fetchNow.ts')>();
  return {
    ...original,
    fetchDevicesNow: (...given: Parameters<typeof original.fetchDevicesNow>) =>
      (fetched.lists as ReturnType<typeof original.fetchDevicesNow> | undefined) ?? original.fetchDevicesNow(...given),
  };
});

/** stands in for the history service of fakegato-history, which needs a homebridge of its own */
class FakeHistory extends hap.Service {
  extra_persist = {};
  constructor() {
    super('History', 'E863F007-079E-48FF-8F27-9C2605A29F52');
  }
  isHistoryLoaded = () => true;
  getExtraPersistedData = () => ({ reset: 5 });
  setExtraPersistedData = () => undefined;
  addEntry = () => undefined;
  getInitialTime = () => undefined;
  save = () => undefined;
}

/** the history service class the next platform gets, none as if fakegato-history was not installed */
let historyClass: HistoryServiceClass | undefined;

let storage: string;
let fhem: FakeFhem | undefined;
let log: CapturedLog;

/** the timer of node, also while the timers are faked */
const setTimeoutReal = globalThis.setTimeout;

const lamp = (name: string, fuuid = 'fuuid-' + name): FhemDevice => ({
  Name: name,
  ...device({ Internals: { NAME: name, FUUID: fuuid }, Readings: { state: 'on' }, PossibleSets: 'on off' }),
});

/** homebridge, as far as the platform deals with it */
function homebridge() {
  const finished: (() => void)[] = [];
  const accessories = new Map<string, PlatformAccessory>();
  const api = {
    hap,
    version: 2.7,
    user: { storagePath: () => storage, configPath: () => join(storage, 'config.json') },
    platformAccessory: PlatformAccessory,
    on: (event: string, handler: () => void) => {
      if (event === 'didFinishLaunching') {
        finished.push(handler);
      }
    },
    registerPlatformAccessories: vi.fn((_plugin: string, _platform: string, added: PlatformAccessory[]) => {
      for (const accessory of added) {
        accessories.set(accessory.UUID, accessory);
      }
    }),
    updatePlatformAccessories: vi.fn(),
    unregisterPlatformAccessories: vi.fn((_plugin: string, _platform: string, removed: PlatformAccessory[]) => {
      for (const accessory of removed) {
        accessories.delete(accessory.UUID);
      }
    }),
  };
  return {
    api,
    accessories,
    launch: () => {
      for (const handler of finished) {
        handler();
      }
    },
  };
}

type Homebridge = ReturnType<typeof homebridge>;

/** a platform for the fhem, with what homebridge kept from before restored */
function platform(
  bridge: Homebridge,
  config: Record<string, unknown> = {},
  restored: PlatformAccessory[] = [],
  plugin: Plugin = { state: new PluginState(hap), storagePath: () => storage, debugServers: new Map() },
): FhemPlatform {
  plugin.state.historyServiceClass = historyClass;
  const created = new FhemPlatform(
    log as unknown as Logging,
    { platform: 'fhemgate', debugPort: false, server: '127.0.0.1', port: fhem?.port, ...config },
    bridge.api as unknown as API,
    plugin,
  );
  for (const accessory of restored) {
    created.configureAccessory(accessory);
  }
  return created;
}

/** a fhem with the devices, and a homebridge that has started and published the accessory of each */
async function launched(devices: FhemDevice[]): Promise<Homebridge> {
  fhem = await startFakeFhem({ devices });
  const bridge = homebridge();
  platform(bridge);
  bridge.launch();
  await waitFor(() => bridge.accessories.size === devices.length, 'the accessories to be registered');
  return bridge;
}

/**
 * Has fhem list the devices from now on, ends its long poll and waits until fhem was asked for
 * them again. Timers have to be faked.
 *
 * @param round how often this was done before in the test
 */
async function relist(devices: FhemDevice[], round: number): Promise<void> {
  const stream = fhem as FakeFhem;
  stream.options.devices = devices;
  stream.endStreams();
  await waitFor(() => log.lines.filter((line) => line.includes('longpoll ended')).length > round, 'the long poll to end');
  vi.advanceTimersByTime(5000);
  await waitFor(() => log.lines.filter((line) => line.includes('got: ')).length > round + 1, 'fhem to be asked');
}

/** what homebridge keeps of an accessory and restores on its next start */
function kept(accessory: PlatformAccessory): PlatformAccessory {
  Object.assign(accessory, { _associatedPlugin: 'homebridge-fhemgate', _associatedPlatform: 'fhemgate' });
  return PlatformAccessory.deserialize(PlatformAccessory.serialize(accessory));
}

/** the answer HomeKit gets for a read: the value, or the status of the error */
const read = (characteristic: hap.Characteristic): Promise<unknown> =>
  characteristic.handleGetRequest().then(
    (value) => value,
    (error: unknown) => (typeof error === 'number' ? error : (error as { hapStatus?: number }).hapStatus),
  );

const switchOf = (accessory: PlatformAccessory | undefined): hap.Characteristic =>
  accessory?.getService(hap.Service.Switch)?.getCharacteristic(hap.Characteristic.On) as hap.Characteristic;

beforeEach(() => {
  fetched.lists = undefined;
  historyClass = undefined;
  storage = mkdtempSync(join(tmpdir(), 'fhemgate-dynamic-'));
  log = createLog();
});

afterEach(async () => {
  // the plugin has no way to stop its long poll. faking the timers keeps it from reconnecting.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await fhem?.close();
  fhem = undefined;
  await new Promise((resolve) => setImmediate(resolve));
  vi.useRealTimers();
  rmSync(storage, { recursive: true, force: true });
});

describe('a dynamic platform', () => {
  it('publishes what fhem lists under the uuids homebridge-fhem gave the devices, once homebridge restored what it kept', async () => {
    fhem = await startFakeFhem({ devices: [lamp('lamp_a'), lamp('lamp_b')] });
    const bridge = homebridge();
    platform(bridge);
    expect(fhem.requests).toHaveLength(0);

    bridge.launch();
    await waitFor(() => bridge.accessories.size === 2, 'the accessories to be registered');

    expect([...bridge.accessories.keys()]).toEqual([hap.uuid.generate('FHEM:fuuid-lamp_a'), hap.uuid.generate('FHEM:fuuid-lamp_b')]);
    expect([...bridge.accessories.values()].map((accessory) => accessory.displayName)).toEqual(['lamp-a', 'lamp-b']);
    expect(bridge.api.registerPlatformAccessories).toHaveBeenCalledWith('homebridge-fhemgate', 'fhemgate', expect.any(Array));
    expect(bridge.accessories.get(hap.uuid.generate('FHEM:fuuid-lamp_a'))?.context).toEqual({
      device: 'lamp_a',
      fuuid: 'fuuid-lamp_a',
      server: 0,
      uuidPrefix: 'FHEM',
    });
  });

  it('builds the accessories homebridge restored again, keeping the ids HomeKit knows them by', async () => {
    const first = await launched([lamp('lamp_a')]);
    const before = [...first.accessories.values()][0] as PlatformAccessory;
    await (fhem as FakeFhem).close();

    fhem = await startFakeFhem({ devices: [lamp('lamp_a')] });
    const restored = kept(before);
    // the ids the bridge gives the accessory from its own cache when it publishes it, before fhem answers
    (restored.getService(hap.Service.Switch) as hap.Service).iid = 9;
    switchOf(restored).iid = 10;
    const second = homebridge();
    platform(second, {}, [restored]);
    second.launch();
    await waitFor(
      () => second.api.updatePlatformAccessories.mock.calls.some(([updated]) => (updated as unknown[]).length === 1),
      'the accessory to be updated',
    );

    expect(second.api.registerPlatformAccessories).not.toHaveBeenCalled();
    expect(restored.getService(hap.Service.Switch)?.iid).toBe(9);
    expect(switchOf(restored).iid).toBe(10);
    expect(await read(switchOf(restored))).toBe(true);
  });

  it('answers that a restored accessory does not respond until fhem listed its device', async () => {
    fhem = await startFakeFhem({ devices: [lamp('lamp_a')], holds: (cmd) => cmd === 'jsonlist2' });
    const first = homebridge();
    const accessory = new PlatformAccessory('lamp-a', hap.uuid.generate('FHEM:fuuid-lamp_a'));
    accessory.addService(hap.Service.Switch, 'lamp_a');
    const restored = kept(accessory);
    platform(first, {}, [restored]);

    expect(await read(switchOf(restored))).toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    await expect(switchOf(restored).handleSetRequest(true)).rejects.toBeDefined();
  });

  it('answers that a device does not respond while fhem can not be reached', async () => {
    const bridge = await launched([lamp('lamp_a')]);
    const accessory = [...bridge.accessories.values()][0];
    expect(await read(switchOf(accessory))).toBe(true);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await (fhem as FakeFhem).close();
    await waitFor(() => log.lines.some((line) => /longpoll (ended|error)/.test(line)), 'the long poll to end');

    expect(await read(switchOf(accessory))).toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    await expect(switchOf(accessory).handleSetRequest(false)).rejects.toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    expect(bridge.api.unregisterPlatformAccessories).not.toHaveBeenCalled();
  });

  it('removes the accessory of a device fhem no longer lists, once it is still gone ten minutes later', async () => {
    const bridge = await launched([lamp('lamp_a'), lamp('lamp_b')]);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await relist([lamp('lamp_a')], 0);
    await waitFor(() => log.lines.some((line) => line.includes('lamp-b is no longer published by fhem')), 'the device to be missed');
    expect(bridge.accessories.size).toBe(2);

    vi.advanceTimersByTime(REMOVAL_DELAY + 1000);
    await waitFor(() => bridge.accessories.size === 1, 'the accessory to be removed');

    expect([...bridge.accessories.values()].map((accessory) => accessory.displayName)).toEqual(['lamp-a']);
    expect(log.lines).toContain('info removing lamp-b, which fhem no longer publishes');
  });

  it('keeps the accessory of a device fhem lists but no accessory could be made of', async () => {
    const bridge = await launched([lamp('lamp_a'), lamp('lamp_b')]);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const broken = lamp('lamp_b');
    delete (broken as Partial<FhemDevice>).Readings;
    for (let round = 0; round < 2; round++) {
      await relist([lamp('lamp_a'), broken], round);
      vi.advanceTimersByTime(REMOVAL_DELAY + 5000);
    }

    expect(bridge.accessories.size).toBe(2);
    expect(log.lines.filter((line) => line.includes('no longer published'))).toEqual([]);
    // what it showed before is no more than a guess now
    expect(await read(switchOf([...bridge.accessories.values()][1]))).toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    expect(await read(switchOf([...bridge.accessories.values()][0]))).toBe(true);
  });

  it('removes the old accessory of a device fhem lists with a new identity, as after it was defined again', async () => {
    const bridge = await launched([lamp('lamp_a', 'fuuid-old')]);
    const old = [...bridge.accessories.keys()];

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await relist([lamp('lamp_a', 'fuuid-new')], 0);
    await waitFor(() => log.lines.some((line) => line.includes('lamp-a is no longer published by fhem')), 'the old accessory to be missed');
    expect(bridge.accessories.size).toBe(2);

    vi.advanceTimersByTime(REMOVAL_DELAY + 1000);
    await waitFor(() => bridge.accessories.size === 1, 'the old accessory to be removed');

    const [uuid, accessory] = [...bridge.accessories][0] ?? [];
    expect(old).not.toContain(uuid);
    expect(accessory?.context).toMatchObject({ device: 'lamp_a', fuuid: 'fuuid-new' });
    expect(await read(switchOf(accessory))).toBe(true);
  });

  it('removes the accessory of a device that is gone in time, also while the one of another is due already', async () => {
    const bridge = await launched([lamp('lamp_a'), lamp('lamp_b'), lamp('lamp_c')]);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await relist([lamp('lamp_a'), lamp('lamp_b')], 0);
    vi.advanceTimersByTime(REMOVAL_DELAY / 2);
    await relist([lamp('lamp_a')], 1);

    vi.advanceTimersByTime(REMOVAL_DELAY / 2);
    await waitFor(() => bridge.accessories.size === 2, 'the first accessory to be removed');
    // the second went missing five minutes and some seconds of listing later
    vi.advanceTimersByTime(REMOVAL_DELAY / 2 + 20_000);
    await waitFor(() => bridge.accessories.size === 1, 'the second accessory to be removed');

    expect([...bridge.accessories.values()].map((accessory) => accessory.displayName)).toEqual(['lamp-a']);
  });

  it('publishes nothing from a second platform in the same homebridge, and hands what homebridge 1 restored on it to the first', async () => {
    const first = await launched([lamp('lamp_a')]);
    const restored = kept([...first.accessories.values()][0] as PlatformAccessory);
    const bridge = homebridge();
    // homebridge 1 creates both platforms, restores what it kept on the one created last and puts it on the bridge
    const plugin: Plugin = { state: new PluginState(hap), storagePath: () => storage, debugServers: new Map() };
    const publishing = platform(bridge, {}, [], plugin);
    const second = platform(bridge, {}, [restored], plugin);
    bridge.accessories.set(restored.UUID, restored);
    bridge.launch();
    await waitFor(() => bridge.api.updatePlatformAccessories.mock.calls.length > 0, 'the accessory to be updated');

    expect(publishing.servers).toHaveLength(1);
    expect(second.servers).toEqual([]);
    // publishing it again would be refused by the bridge, which has an accessory with the uuid
    expect(bridge.api.registerPlatformAccessories).not.toHaveBeenCalled();
    expect(await read(switchOf(bridge.accessories.get(restored.UUID)))).toBe(true);
    expect(log.errors()).toContain(
      'error there is another fhemgate platform on this bridge. this one publishes nothing: merge them into one entry with connections, see docs/configuration.md.',
    );
  });

  it('keeps the Eve history of a device working through a listing that leaves the device out', async () => {
    const door = (readings: boolean): FhemDevice => {
      const d = lamp('door');
      d.Attributes = {
        genericDeviceType: 'ContactSensor',
        homebridgeMapping: 'ContactSensorState=state,values=closed:CONTACT_DETECTED;open:CONTACT_NOT_DETECTED history=size=16',
      };
      d.Readings = readings ? { state: { Value: 'closed', Time: '2026-11-20 10:00:00' } } : (undefined as never);
      return d;
    };
    historyClass = FakeHistory as unknown as HistoryServiceClass;
    const bridge = await launched([door(true)]);
    // the reset of the history, which Eve reads
    const reset = () =>
      [...bridge.accessories.values()][0]?.services
        .find((service) => service.UUID === 'E863F007-079E-48FF-8F27-9C2605A29F52')
        ?.characteristics.find((each) => each.UUID === EveUUIDs.Reset) as hap.Characteristic;
    expect(await read(reset())).toBe(5);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await relist([door(false)], 0);
    await relist([door(true)], 1);

    expect(await read(reset())).toBe(5);
  });

  it('says so when homebridge kept accessories that were made with another migrateFrom', () => {
    const bridge = homebridge();
    const accessory = new PlatformAccessory('lamp-a', hap.uuid.generate('homebridge-fhem.FHEM:fuuid-lamp_a'));
    accessory.context = { uuidPrefix: 'homebridge-fhem.FHEM' };
    platform(bridge, { port: 1 }, [kept(accessory)]);

    bridge.launch();

    expect(log.lines).toContain(
      'warn 1 accessories homebridge kept were made with migrateFrom "homebridge-fhem.FHEM". they are not published again and stay without response: set migrateFrom back, or remove them in the Homebridge UI.',
    );
  });

  it(`publishes no more than the ${MAX_BRIDGED_ACCESSORIES} accessories a HomeKit bridge takes, and says what to do`, async () => {
    const devices = Array.from({ length: MAX_BRIDGED_ACCESSORIES + 1 }, (_, index) => lamp(`lamp_${String(index).padStart(3, '0')}`));
    fhem = await startFakeFhem({ devices });
    const bridge = homebridge();
    platform(bridge);
    bridge.launch();
    await waitFor(() => bridge.accessories.size === MAX_BRIDGED_ACCESSORIES, 'the accessories to be registered');

    expect(log.lines.filter((line) => line.startsWith('warn ') && !line.includes('siri'))).toEqual([
      'warn 1 devices are not published: a HomeKit bridge takes 149 accessories at most, and HomeKit refuses a bridge with more. ' +
        'narrow the filter, or split the devices over several fhemgate platforms with different filters and run each as a child bridge.',
    ]);
    expect(log.errors()).toEqual(['error lamp-149 is not published: the bridge has 149 accessories, which is all a HomeKit bridge takes']);
  });

  it('makes the uuids with the platform name of migrateFrom, and publishes them before homebridge publishes the bridge', async () => {
    fhem = await startFakeFhem({ devices: [lamp('lamp_a')], holds: (cmd) => cmd === 'jsonlist2' });
    fetched.lists = [[lamp('lamp_a')]];
    const bridge = homebridge();
    platform(bridge, { migrateFrom: 'homebridge-fhem.FHEM' });

    bridge.launch();

    expect([...bridge.accessories.keys()]).toEqual([hap.uuid.generate('homebridge-fhem.FHEM:fuuid-lamp_a')]);
    expect(log.lines).toContain('info migrateFrom: fetching the devices from fhem before homebridge publishes the bridge');
    // until fhem has listed the devices itself, what was fetched for homebridge sends nothing
    expect(await read(switchOf([...bridge.accessories.values()][0]))).toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  });

  it('does not fetch the devices before homebridge publishes the bridge when homebridge restored accessories', async () => {
    fhem = await startFakeFhem({ devices: [lamp('lamp_a')] });
    const bridge = homebridge();
    const accessory = new PlatformAccessory('lamp-a', hap.uuid.generate('FHEM:fuuid-lamp_a'));
    platform(bridge, { migrateFrom: 'FHEM' }, [kept(accessory)]);

    bridge.launch();

    expect(log.lines.filter((line) => line.includes('migrateFrom'))).toEqual([]);
  });

  // the process that fetches the devices is run for real only by the end-to-end test in migration.e2e.ts:
  // here it would wait for a fhem that answers from this very process
  it('goes on when fhem can not be reached before homebridge publishes the bridge, and says what that means', () => {
    const bridge = homebridge();
    platform(bridge, { migrateFrom: 'FHEM', port: 1 });

    bridge.launch();

    expect(bridge.accessories.size).toBe(0);
    expect(log.errors()).toContain(
      'error migrateFrom: fhem could not be asked for its devices before homebridge publishes the bridge. HomeKit takes the accessories of http://127.0.0.1:1/fhem for new ones.',
    );
  });
});

describe('a change in fhem while homebridge runs', () => {
  const lightOf = (accessory: PlatformAccessory | undefined) => accessory?.getService(hap.Service.Lightbulb);
  const accessoryOf = (bridge: Homebridge, name: string, fuuid = 'fuuid-' + name) => bridge.accessories.get(hap.uuid.generate('FHEM:' + fuuid));
  /** how often fhem was asked for the devices */
  const lists = () => (fhem as FakeFhem).commands.filter((cmd) => cmd.startsWith('jsonlist2') && !cmd.includes('TYPE=siri')).length;
  /** what was logged that is about the device */
  const linesOf = (name: string) => log.lines.filter((line) => line.includes(name) || line.includes(name.replace('_', '-')));

  /** a fhem with the devices and a homebridge that published them, with the timers faked from then on */
  async function running(devices: FhemDevice[], config: Record<string, unknown> = {}): Promise<Homebridge> {
    fhem = await startFakeFhem({ devices });
    const bridge = homebridge();
    platform(bridge, config);
    bridge.launch();
    await waitFor(() => bridge.accessories.size === devices.length, 'the accessories to be registered');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    log.clear();
    return bridge;
  }

  /** sends the events, and resolves once the plugin has seen them: they arrive in order, and the last ones switch the lamp */
  async function send(lampOn: hap.Characteristic, ...events: [informId: string, value: string][]): Promise<void> {
    const informId = (lampOn as unknown as { FHEM_mapping: { informId: string } }).FHEM_mapping.informId;
    const seen: unknown[] = [];
    const listener = ({ newValue }: { newValue: unknown }) => seen.push(newValue);
    lampOn.on('change' as never, listener as never);
    for (const [id, value] of [...events, [informId, 'off'], [informId, 'on']] as const) {
      (fhem as FakeFhem).event(id, value);
    }
    await waitFor(() => seen.length === 2, 'the events to arrive');
    lampOn.removeListener('change', listener);
  }

  /** fhem is quiet for long enough, and lists the devices once more */
  async function listedAgain(): Promise<void> {
    const before = lists();
    const got = log.debugLines.filter((line) => line.includes('got: ')).length;
    vi.advanceTimersByTime(CHANGES_QUIET);
    await waitFor(() => lists() > before && log.debugLines.filter((line) => line.includes('got: ')).length > got, 'the devices to be listed again');
  }

  /** gives whatever should not happen the time to do so */
  const settled = () => new Promise((resolve) => setTimeoutReal(resolve, 50));

  it('publishes a device that is new, and leaves the others alone', async () => {
    const bridge = await running([lamp('lamp_a')]);
    const on = switchOf(accessoryOf(bridge, 'lamp_a'));
    const server = fhem as FakeFhem;

    server.options.devices = [lamp('lamp_a'), lamp('lamp_b')];
    await send(on, ['global-DEFINED', 'lamp_b'], ['lamp_b-a-room', 'HomeKit']);
    expect(lists()).toBe(1);
    await listedAgain();
    await waitFor(() => bridge.accessories.size === 2, 'the new accessory to be registered');

    expect(accessoryOf(bridge, 'lamp_b')?.displayName).toBe('lamp-b');
    expect(await read(switchOf(accessoryOf(bridge, 'lamp_b')))).toBe(true);
    // the one that was there is the very same, and nothing is said about it
    expect(switchOf(accessoryOf(bridge, 'lamp_a'))).toBe(on);
    expect(log.lines).toEqual(['log lamp_b is switch']);
    expect(bridge.api.updatePlatformAccessories).not.toHaveBeenCalled();
  });

  it('opens the long poll again for a device that is new, once, as an older fhem sends no events of it before', async () => {
    const bridge = await running([lamp('lamp_a')]);
    const server = fhem as FakeFhem;
    expect(server.streams).toHaveLength(1);

    server.options.devices = [lamp('lamp_a'), lamp('lamp_b')];
    await send(switchOf(accessoryOf(bridge, 'lamp_a')), ['global-DEFINED', 'lamp_b']);
    await listedAgain();
    await waitFor(() => bridge.accessories.size === 2, 'the new accessory to be registered');
    vi.advanceTimersByTime(LISTING_PAUSE * 5);
    await settled();

    expect(server.streams).toHaveLength(2);
    expect(server.openStreams()).toBe(1);
    expect(lists()).toBe(2);
    server.event('lamp_b-state', 'off');
    await waitFor(() => switchOf(accessoryOf(bridge, 'lamp_b')).value === false, 'the event of the new device');
    // fhem was there all the time
    expect(log.lines.filter((line) => line.includes('longpoll'))).toEqual([]);

    // it is open for all devices now, and stays so when something else changes
    await send(switchOf(accessoryOf(bridge, 'lamp_a')), ['lamp_b-a-alias', 'Lamp']);
    await listedAgain();
    expect(server.streams).toHaveLength(2);
  });

  it('answers HomeKit as before while the long poll is opened again', async () => {
    const bridge = await running([lamp('lamp_a')]);
    const server = fhem as FakeFhem;
    const on = switchOf(accessoryOf(bridge, 'lamp_a'));
    await send(on, ['global-DEFINED', 'lamp_b']);

    server.options.streamsHang = true;
    vi.advanceTimersByTime(CHANGES_QUIET);
    await waitFor(() => server.streams.length === 2, 'the long poll to be opened again');

    expect(await read(on)).toBe(true);
    await expect(on.handleSetRequest(false)).resolves.not.toThrow();
  });

  it('lists the devices as after any other loss when the long poll can not be opened again', async () => {
    const bridge = await running([lamp('lamp_a')]);
    const server = fhem as FakeFhem;
    server.options.devices = [lamp('lamp_a'), lamp('lamp_b')];
    await send(switchOf(accessoryOf(bridge, 'lamp_a')), ['global-DEFINED', 'lamp_b']);

    server.options.streamStatus = 500;
    vi.advanceTimersByTime(CHANGES_QUIET);
    await waitFor(() => log.lines.some((line) => line.includes('longpoll')), 'the long poll to be refused');
    expect(await read(switchOf(accessoryOf(bridge, 'lamp_a')))).toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);

    server.options.streamStatus = undefined;
    vi.advanceTimersByTime(10_000);
    await waitFor(() => bridge.accessories.size === 2, 'the new accessory to be registered');
    expect(await read(switchOf(accessoryOf(bridge, 'lamp_a')))).toBe(true);
    expect(lists()).toBe(2);
  });

  it('builds the accessory of a device again whose attributes changed, and only that one', async () => {
    const bridge = await running([lamp('lamp_a'), lamp('lamp_b')]);
    const [a, b] = [accessoryOf(bridge, 'lamp_a'), accessoryOf(bridge, 'lamp_b')];
    const on = switchOf(a);

    const light = lamp('lamp_b');
    light.Attributes = { genericDeviceType: 'light' };
    (fhem as FakeFhem).options.devices = [lamp('lamp_a'), light];
    await send(on, ['lamp_b-a-genericDeviceType', 'light']);
    await listedAgain();
    await waitFor(() => lightOf(b) !== undefined, 'the lamp to be a light');

    expect(accessoryOf(bridge, 'lamp_b')).toBe(b);
    expect(b?.getService(hap.Service.Switch)).toBeUndefined();
    expect(switchOf(a)).toBe(on);
    expect(log.lines).toEqual(['log lamp_b is light']);
    expect(bridge.api.updatePlatformAccessories.mock.calls.at(-1)?.[0]).toEqual([b]);
    // its events were heard before as well
    expect((fhem as FakeFhem).streams).toHaveLength(1);

    (fhem as FakeFhem).event('lamp_b-state', 'off');
    await waitFor(() => lightOf(b)?.getCharacteristic(hap.Characteristic.On).value === false, 'the event of the light');
  });

  it('keeps the accessory of a device that is renamed', async () => {
    const bridge = await running([lamp('lamp_a'), lamp('lamp_b')]);
    const b = accessoryOf(bridge, 'lamp_b');
    const server = fhem as FakeFhem;

    server.options.devices = [lamp('lamp_a'), lamp('desk', 'fuuid-lamp_b')];
    await send(switchOf(accessoryOf(bridge, 'lamp_a')), ['global-RENAMED', 'lamp_b desk']);
    await listedAgain();
    await waitFor(() => b?.context.device === 'desk', 'the accessory to be the one of the renamed device');

    expect([...bridge.accessories.values()]).toHaveLength(2);
    expect(accessoryOf(bridge, 'lamp_b')).toBe(b);
    expect(log.lines).toEqual(['log desk is switch']);
    expect(server.streams).toHaveLength(2);

    server.event('desk-state', 'off');
    await waitFor(() => switchOf(b).value === false, 'the event under the new name');
    await switchOf(b).handleSetRequest(true);
    await waitFor(() => server.commands.includes('set desk on'), 'the command under the new name');

    vi.advanceTimersByTime(REMOVAL_DELAY * 2);
    await settled();
    expect(accessoryOf(bridge, 'lamp_b')).toBe(b);
  });

  it('removes the accessory of a device that is deleted ten minutes later, and leaves the others alone', async () => {
    const bridge = await running([lamp('lamp_a'), lamp('lamp_b')]);
    const [a, b] = [accessoryOf(bridge, 'lamp_a'), accessoryOf(bridge, 'lamp_b')];
    const on = switchOf(a);

    (fhem as FakeFhem).options.devices = [lamp('lamp_a')];
    await send(on, ['global-DELETED', 'lamp_b']);
    await listedAgain();
    await waitFor(() => linesOf('lamp_b').some((line) => line.includes('no longer published by fhem')), 'the device to be missed');
    expect(await read(switchOf(b))).toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    expect(bridge.accessories.size).toBe(2);

    vi.advanceTimersByTime(REMOVAL_DELAY + 1000);
    await waitFor(() => bridge.accessories.size === 1, 'the accessory to be removed');

    expect(switchOf(a)).toBe(on);
    expect(await read(on)).toBe(true);
    expect(linesOf('lamp_a')).toEqual([]);
  });

  it('has the accessory of a device answer again that was deleted and is back within ten minutes', async () => {
    const bridge = await running([lamp('lamp_a'), lamp('lamp_b')]);
    const on = switchOf(accessoryOf(bridge, 'lamp_a'));
    const b = accessoryOf(bridge, 'lamp_b');
    const server = fhem as FakeFhem;

    server.options.devices = [lamp('lamp_a')];
    await send(on, ['global-DELETED', 'lamp_b']);
    await listedAgain();
    await waitFor(() => linesOf('lamp_b').length > 0, 'the device to be missed');

    server.options.devices = [lamp('lamp_a'), lamp('lamp_b')];
    vi.advanceTimersByTime(LISTING_PAUSE);
    await send(on, ['global-DEFINED', 'lamp_b']);
    await listedAgain();
    await waitFor(() => linesOf('lamp_b').some((line) => line.includes('is switch')), 'the device to be back');

    expect(await read(switchOf(b))).toBe(true);
    vi.advanceTimersByTime(REMOVAL_DELAY * 2);
    await settled();
    expect(accessoryOf(bridge, 'lamp_b')).toBe(b);
  });

  it('does not list the devices for what makes no difference to them', async () => {
    const named = lamp('lamp_a');
    named.Attributes = { room: 'HomeKit', alias: 'Lamp' };
    named.Readings['a-counter'] = { Value: '1', Time: '2026-12-22 10:00:00' };
    const bridge = await running([named], { filter: 'room=HomeKit' });

    await send(
      switchOf(accessoryOf(bridge, 'lamp_a')),
      ['global-DELETED', 'some_timer'],
      ['some_plot-a-label', 'Temperature'],
      ['global-DELETEATTR', 'some_plot label'],
      ['lamp_a-a-alias', 'Lamp'],
      ['lamp_a-a-counter', '2'],
      ['lamp_a-pct', '40'],
      ['global-a-userattr', 'genericDeviceType homebridgeMapping'],
      ['global-SAVE', ''],
    );
    vi.advanceTimersByTime(CHANGES_PATIENCE * 2);
    await settled();

    expect(lists()).toBe(1);
  });

  it.each<[string, string, string, Record<string, unknown>]>([
    ['gets the attribute the filter asks for', 'lamp_b-a-room', 'HomeKit', { filter: 'room=HomeKit' }],
    ['is no longer ignored', 'global-DELETEATTR', 'lamp_b ignore', { filter: 'room=HomeKit' }],
    ['gets an attribute a filter in perl may look at', 'lamp_b-a-group', 'Lights', { filter: '{ my_devices() }' }],
  ])('publishes a device that was there before when it %s', async (_when, informId, value, config) => {
    const bridge = await running([lamp('lamp_a')], config);

    (fhem as FakeFhem).options.devices = [lamp('lamp_a'), lamp('lamp_b')];
    await send(switchOf(accessoryOf(bridge, 'lamp_a')), [informId, value]);
    await listedAgain();
    await waitFor(() => bridge.accessories.size === 2, 'the accessory to be registered');

    expect((fhem as FakeFhem).streams).toHaveLength(1);
  });

  it('lists the devices once for many changes, and again for a later one only when a minute has passed', async () => {
    const bridge = await running([lamp('lamp_a')]);
    const on = switchOf(accessoryOf(bridge, 'lamp_a'));

    for (const [informId, value] of [
      ['lamp_a-a-alias', 'One'],
      ['lamp_a-a-alias', 'Two'],
      ['lamp_a-MODIFIED', 'lamp_a'],
    ] as const) {
      await send(on, [informId, value]);
      vi.advanceTimersByTime(CHANGES_QUIET - 1);
    }
    expect(lists()).toBe(1);
    await listedAgain();
    expect(lists()).toBe(2);

    await send(on, ['lamp_a-a-alias', 'Three']);
    vi.advanceTimersByTime(LISTING_PAUSE - 1);
    await settled();
    expect(lists()).toBe(2);

    vi.advanceTimersByTime(1);
    await listedAgain();
    expect(lists()).toBe(3);
  });

  it('lists the devices again for a change that comes while they are being listed', async () => {
    const bridge = await running([lamp('lamp_a')]);
    const server = fhem as FakeFhem;
    const on = switchOf(accessoryOf(bridge, 'lamp_a'));
    server.options.holds = (cmd) => cmd === 'jsonlist2';
    await send(on, ['lamp_a-MODIFIED', 'lamp_a']);
    vi.advanceTimersByTime(CHANGES_QUIET);
    await waitFor(() => server.held() === 1, 'the devices to be asked for');

    // the list may have been made before the device was deleted, which the plugin did not know of
    await send(on, ['global-DELETED', 'lamp_b']);
    server.options.holds = undefined;
    server.release();
    await waitFor(() => log.debugLines.some((line) => line.includes('got: ')), 'the devices to be listed');
    vi.advanceTimersByTime(LISTING_PAUSE);
    await listedAgain();

    expect(lists()).toBe(3);
  });

  it('takes over the readings that differ in the list, but not over an event that is newer', async () => {
    const bridge = await running([lamp('lamp_a'), lamp('lamp_b')]);
    const server = fhem as FakeFhem;
    const [a, b] = [switchOf(accessoryOf(bridge, 'lamp_a')), switchOf(accessoryOf(bridge, 'lamp_b'))];
    server.options.holds = (cmd) => cmd === 'jsonlist2';
    await send(a, ['lamp_a-MODIFIED', 'lamp_a']);
    vi.advanceTimersByTime(CHANGES_QUIET);
    await waitFor(() => server.held() === 1, 'the devices to be asked for');

    // lamp_a is switched after fhem made the list, which has it on. lamp_b was, and the event of it was missed.
    server.event('lamp_a-state', 'off');
    await waitFor(() => a.value === false, 'the event');
    const missed = lamp('lamp_b');
    missed.Readings.state = { Value: 'off', Time: '2026-12-22 10:00:00' };
    server.options.devices = [lamp('lamp_a'), missed];
    server.release();
    await waitFor(() => b.value === false, 'the reading from the list');

    expect(a.value).toBe(false);
    expect(switchOf(accessoryOf(bridge, 'lamp_b'))).toBe(b);
    expect(log.lines).toEqual([]);
  });

  it('hears an event after an outage that has the value from before it', async () => {
    const bridge = await running([lamp('lamp_a')]);
    const missed = lamp('lamp_a');
    missed.Readings.state = { Value: 'off', Time: '2026-12-22 10:00:00' };

    // it was on, and was switched off while fhem could not be reached. relist counts the first list, whose line was cleared.
    log.lines.push('info got: ');
    await relist([missed], 0);
    await waitFor(() => switchOf(accessoryOf(bridge, 'lamp_a')).value === false, 'the reading from the list');

    (fhem as FakeFhem).event('lamp_a-state', 'on');
    await waitFor(() => switchOf(accessoryOf(bridge, 'lamp_a')).value === true, 'the event');
  });

  it('builds an accessory with an event that is newer than the list, and hears the next one', async () => {
    const bridge = await running([lamp('lamp_a')]);
    const server = fhem as FakeFhem;
    const before = switchOf(accessoryOf(bridge, 'lamp_a'));
    server.options.holds = (cmd) => cmd === 'jsonlist2';
    await send(before, ['lamp_a-MODIFIED', 'lamp_a']);
    vi.advanceTimersByTime(CHANGES_QUIET);
    await waitFor(() => server.held() === 1, 'the devices to be asked for');

    // the list has the lamp on, and an attribute that has its accessory built again
    server.event('lamp_a-state', 'off');
    await waitFor(() => before.value === false, 'the event');
    const changed = lamp('lamp_a');
    changed.Attributes.alias = 'Lampe';
    server.options.devices = [changed];
    const got = log.debugLines.filter((line) => line.includes('got: ')).length;
    server.release();
    await waitFor(() => log.debugLines.filter((line) => line.includes('got: ')).length > got, 'the list');
    await settled();
    expect(switchOf(accessoryOf(bridge, 'lamp_a')).value).toBe(false);

    server.event('lamp_a-state', 'on');
    await waitFor(() => switchOf(accessoryOf(bridge, 'lamp_a')).value === true, 'the next event');
  });

  describe('of a CCU', () => {
    /** a HmIP-RGBW as fhem lists it, with or without what HMCCU reads from the CCU some time after fhem started */
    const rgbw = (known: boolean): FhemDevice => ({
      Name: 'rgbw',
      ...device({
        Internals: {
          NAME: 'rgbw',
          TYPE: 'HMCCUCHN',
          FUUID: 'fuuid-rgbw',
          ccutype: 'HmIP-RGBW',
          ...(known ? { ccurolectrl: 'UNIVERSAL_LIGHT_RECEIVER', ccurolestate: 'UNIVERSAL_LIGHT_RECEIVER' } : {}),
        },
        Readings: { state: 'on', pct: '40', level: '40' },
        PossibleSets: known ? 'on off pct' : '',
      }),
    });

    it('has its light back after a restart of fhem, once HMCCU has read from the CCU what it is', async () => {
      const bridge = await running([rgbw(true)]);
      log.lines.push('info got: ');
      await relist([rgbw(false)], 0);
      await waitFor(() => log.lines.some((line) => line.includes('no accessory created for rgbw')), 'the light to be missing');
      const light = () => lightOf(accessoryOf(bridge, 'rgbw'))?.getCharacteristic(hap.Characteristic.On) as hap.Characteristic;
      expect(await read(light())).toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);

      // no event tells that HMCCU is done
      (fhem as FakeFhem).options.devices = [rgbw(true)];
      vi.advanceTimersByTime(CCU_WAIT);
      await waitFor(() => log.lines.includes('log rgbw is light'), 'the light');
      await settled();

      expect(await read(light())).toBe(true);
      const before = lists();
      vi.advanceTimersByTime(CCU_WAIT * 10);
      await settled();
      expect(lists()).toBe(before);
    });

    it('is asked for less and less often, and not for ever, when a device never gets a role', async () => {
      fhem = await startFakeFhem({ devices: [rgbw(false)] });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const bridge = homebridge();
      platform(bridge);
      bridge.launch();
      /** lets the time pass in steps, with an event in each: a long poll that is quiet for 15 minutes is opened again */
      const pass = async (milliseconds: number) => {
        for (let left = milliseconds; left > 0; left -= 5 * 60_000) {
          (fhem as FakeFhem).event('other-state', 'on');
          await settled();
          vi.advanceTimersByTime(Math.min(left, 5 * 60_000));
        }
        await settled();
      };
      const told = () => log.lines.filter((line) => line.includes('HMCCU has not read')).length;

      for (let attempt = 0; attempt < CCU_ATTEMPTS; attempt++) {
        await waitFor(() => told() === attempt + 1, 'the wait to start');
        expect(lists()).toBe(attempt + 1);
        await pass(CCU_WAIT * 2 ** attempt - 1);
        expect(lists()).toBe(attempt + 1);
        vi.advanceTimersByTime(1);
      }
      await waitFor(() => lists() === CCU_ATTEMPTS + 1, 'the last listing');
      await pass(CCU_WAIT * 2 ** CCU_ATTEMPTS);

      expect(lists()).toBe(CCU_ATTEMPTS + 1);
      expect(told()).toBe(CCU_ATTEMPTS);
    });
  });

  it('leaves a blind on its way to where HomeKit moved it, also when the list has it somewhere else', async () => {
    const blind = (pct: string): FhemDevice => ({
      Name: 'blind_c',
      ...device({
        Internals: { NAME: 'blind_c', FUUID: 'fuuid-blind_c' },
        Readings: { state: pct, pct },
        PossibleSets: 'pct:slider,0,1,100',
        Attributes: { genericDeviceType: 'blind' },
      }),
    });
    const bridge = await running([lamp('lamp_a'), blind('100')]);
    const covering = accessoryOf(bridge, 'blind_c')?.getService(hap.Service.WindowCovering);
    const [current, target] = [hap.Characteristic.CurrentPosition, hap.Characteristic.TargetPosition].map((type) => covering?.getCharacteristic(type));
    await target?.handleSetRequest(0);

    (fhem as FakeFhem).options.devices = [lamp('lamp_a'), blind('58')];
    await send(switchOf(accessoryOf(bridge, 'lamp_a')), ['lamp_a-MODIFIED', 'lamp_a']);
    await listedAgain();
    await waitFor(() => current?.value === 58, 'the position from the list');
    expect(target?.value).toBe(0);

    (fhem as FakeFhem).event('blind_c-pct', '0');
    await waitFor(() => current?.value === 0, 'the blind to arrive');
    expect(target?.value).toBe(0);
  });

  it('keeps what is published when a new device has the same identity', async () => {
    // a copy of a device that is sorted before it
    const bridge = await running([lamp('lamp_b', 'fuuid-same')]);
    const on = switchOf(accessoryOf(bridge, 'lamp_b', 'fuuid-same'));

    (fhem as FakeFhem).options.devices = [lamp('lamp_a', 'fuuid-same'), lamp('lamp_b', 'fuuid-same')];
    await send(on, ['global-DEFINED', 'lamp_a']);
    await listedAgain();
    await waitFor(() => log.lines.some((line) => line.includes('has the identity of an accessory')), 'the copy to be left out');

    expect(bridge.accessories.size).toBe(1);
    expect(switchOf(accessoryOf(bridge, 'lamp_b', 'fuuid-same'))).toBe(on);
    await on.handleSetRequest(false);
    await waitFor(() => (fhem as FakeFhem).commands.includes('set lamp_b off'), 'the command for the device that was published');
  });

  it('publishes a device the bridge had no room for once there is some', async () => {
    const devices = Array.from({ length: MAX_BRIDGED_ACCESSORIES + 1 }, (_, index) => lamp(`lamp_${String(index).padStart(3, '0')}`));
    fhem = await startFakeFhem({ devices });
    const bridge = homebridge();
    platform(bridge);
    bridge.launch();
    await waitFor(() => bridge.accessories.size === MAX_BRIDGED_ACCESSORIES, 'the accessories to be registered');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const on = switchOf(accessoryOf(bridge, 'lamp_001'));
    log.clear();

    fhem.options.devices = devices.slice(1);
    await send(on, ['global-DELETED', 'lamp_000']);
    await listedAgain();
    await waitFor(() => linesOf('lamp_000').length > 0, 'the device to be missed');
    vi.advanceTimersByTime(REMOVAL_DELAY + 1000);
    await waitFor(() => bridge.accessories.size === MAX_BRIDGED_ACCESSORIES - 1, 'the accessory to be removed');
    // that there is no room was said when homebridge started
    expect(log.errors()).toEqual([]);

    vi.advanceTimersByTime(LISTING_PAUSE);
    await send(on, ['lamp_001-MODIFIED', 'lamp_001']);
    await listedAgain();
    await waitFor(() => bridge.accessories.size === MAX_BRIDGED_ACCESSORIES, 'the one that was left out to be registered');

    expect(await read(switchOf(accessoryOf(bridge, 'lamp_149')))).toBe(true);
  });

  it('is seen by both connections to one fhem, which share its long poll', async () => {
    const inRoom = (room: string, ...names: string[]) => names.map((name) => ({ ...lamp(name), Attributes: { room } }));
    const rooms: Record<string, FhemDevice[]> = { up: inRoom('up', 'lamp_a'), down: inRoom('down', 'lamp_b') };
    fhem = await startFakeFhem({
      answer: (cmd) => {
        const devices = rooms[/^jsonlist2 room=(.*)$/.exec(cmd)?.[1] ?? ''];
        return devices && { body: JSON.stringify({ Results: devices, totalResultsReturned: devices.length }) };
      },
    });
    const bridge = homebridge();
    platform(bridge, { filter: 'room=up', connections: [{ server: '127.0.0.1', port: fhem.port, filter: 'room=down' }] });
    bridge.launch();
    await waitFor(() => bridge.accessories.size === 2, 'the accessories to be registered');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    expect(fhem.streams).toHaveLength(1);

    rooms.down = inRoom('down', 'lamp_b', 'lamp_c');
    await send(switchOf(accessoryOf(bridge, 'lamp_a')), ['global-DEFINED', 'lamp_c']);
    await listedAgain();
    await waitFor(() => bridge.accessories.size === 3, 'the new accessory to be registered');
    vi.advanceTimersByTime(LISTING_PAUSE * 5);
    await settled();

    expect(accessoryOf(bridge, 'lamp_c')?.context.server).toBe(1);
    expect(fhem.streams).toHaveLength(2);
    expect(fhem.openStreams()).toBe(1);
    expect(lists()).toBe(4);
  });
});
