// one fhem a platform publishes the devices of
import type { Logging } from 'homebridge';
import { FhemAccessory, type Skipped } from './accessory/accessory.ts';
import { baseUrl, isSwitchedOn, loadJsFunctions, optionalSwitch, type ConnectionConfig } from './config.ts';
import { definitionOf } from './devices/definition.ts';
import { IdentityStore } from './devices/identityStore.ts';
import { awaitsCcu } from './devices/rules/hmccu.ts';
import type { Jsonlist2Device } from './devices/types.ts';
import { ChangeTimer } from './fhem/changeTimer.ts';
import { describeError, execute, fetchDevices, type FhemConnection } from './fhem/client.ts';
import { reopenLongpoll, startLongpoll, type LongpollListener } from './fhem/eventStream.ts';
import type { DevicesRequest } from './fhem/fetchNow.ts';
import { retryDelayAfterError, type DefinitionChange } from './fhem/protocol.ts';
import type { Plugin } from './platform.ts';
import { version } from './settings.ts';
import type { PluginState } from './state/pluginState.ts';

/**
 * Milliseconds before the devices are listed again while HMCCU has not read from the CCU what some
 * of them are. Each further wait is twice as long.
 */
export const CCU_WAIT = 30 * 1000;

/** how often they are listed again for that, which is for about an hour. some devices never get a role. */
export const CCU_ATTEMPTS = 7;

/** what became of a device fhem listed: an accessory, or why not */
export type Outcome = 'published' | Skipped | 'outOfScope' | 'failed';

/** the devices fhem listed, and the accessories made of them */
export interface Listing {
  accessories: FhemAccessory[];
  /** those of the accessories that are the ones of the listing before, as nothing changed for them */
  kept: Set<FhemAccessory>;
  /** what became of each device, by its name in fhem */
  devices: Map<string, Outcome>;
}

/** a device of the last listing */
interface Listed {
  /** what was made of it, see definitionOf */
  definition: string;
  attributes: Record<string, string | undefined>;
  readings: Set<string>;
  outcome: Outcome;
  /** none for a device that is no accessory, or whose accessory the platform turned down */
  accessory?: FhemAccessory;
}

/** what is done when the long poll of a fhem says there is something to list */
export interface ServerListener {
  /** FHEMWEB has answered the long poll: when homebridge starts, and when fhem is back after it was away */
  connected?: () => void;
  /** the definition of devices changed in fhem, which has been quiet since: see update */
  changed?: () => void;
}

// the fhem that looks at the attributes of each FHEMWEB, by its url
const checkers = new WeakMap<PluginState, Map<string, FhemServer>>();

/** whether the fhem is the one that looks at the attributes of the FHEMWEB, which the first to ask is */
function checkedBy(state: PluginState, url: string, server: FhemServer): boolean {
  let byUrl = checkers.get(state);
  if (byUrl === undefined) {
    byUrl = new Map();
    checkers.set(state, byUrl);
  }
  if (!byUrl.has(url)) {
    byUrl.set(url, server);
  }
  return byUrl.get(url) === server;
}

/** the name of a listed device. a device without internals, which fhem should not send, has none and is reported where it is built. */
const nameOf = (s: Jsonlist2Device | null): string | undefined => (s as { Internals?: { NAME?: string } } | null)?.Internals?.NAME;

/**
 * One fhem: the connection to its FHEMWEB, the long poll that keeps the readings current, and
 * the devices its filter selects. The accessories of a fhem refer to it for what they need of
 * the configuration.
 */
export class FhemServer {
  readonly log: Logging;

  /** the devspec that selects the devices to publish */
  readonly filter: string | undefined;
  /** the functions of the jsFunctions file, or its name while it is not loaded */
  jsFunctions?: unknown;
  /** the scopes this platform serves, as text separated by commas or as a list */
  readonly scope: unknown;
  /** whether mappings may carry JavaScript */
  readonly allowInlineFunctions: boolean;

  /** not there for a fhem without a server */
  declare connection?: FhemConnection;
  /** the name of the siri device in fhem, once it was found */
  declare siri_device?: string;

  readonly #plugin: Plugin;
  /** the devices of the last listing, by their name in fhem */
  readonly #listed = new Map<string, Listed>();
  /** the devices that are new, or have a new name, since the long poll was opened. see reopenLongpoll. */
  readonly #unheard = new Set<string>();
  /** waits for a good moment to list the devices after something changed */
  readonly #changes = new ChangeTimer(() => {
    this.#listChanges();
  });
  #onChanged?: () => void;
  /** how the long poll tells what happens to it, once it was started */
  #longpoll?: LongpollListener;
  /** the wait before the devices are listed again for those that wait for the CCU, see #awaitCcu */
  #ccuWait?: ReturnType<typeof setTimeout>;
  /** how often they were listed again for that since fhem was reached */
  #ccuAttempts = 0;
  /** set while fhem is asked for its devices */
  #listing = false;
  /** the wait before fhem is asked again for its devices, after it did not list them */
  #retry?: ReturnType<typeof setTimeout>;

  /** what each device was first published as, kept in the storage directory of homebridge */
  get identities(): IdentityStore {
    return (this.#plugin.identities ??= new IdentityStore(this.#plugin.storagePath()));
  }

  constructor(log: Logging, config: ConnectionConfig, plugin: Plugin) {
    this.#plugin = plugin;
    this.log = log;

    this.filter = config.filter;
    this.jsFunctions = config.jsFunctions;
    this.scope = config.scope;
    if (config.scope !== undefined && typeof config.scope !== 'string' && !Array.isArray(config.scope)) {
      log.error('config: scope has to be text or a list. publishing every device.');
      this.scope = undefined;
    }
    this.allowInlineFunctions = isSwitchedOn(config.allowInlineFunctions);

    if (config.server === undefined) {
      log.error('incomplete configuration ');
      return;
    }

    if (config.jsFunctions !== undefined) {
      const functions = loadJsFunctions(config.jsFunctions, plugin.storagePath(), log);
      if (functions === undefined) {
        delete this.jsFunctions;
      } else {
        this.jsFunctions = functions;
      }
    }

    this.connection = {
      base_url: baseUrl(config, log),
      log: log,
      rejectUnauthorized: optionalSwitch(config.rejectUnauthorized),
    };
    // user and password are there to be sent, not to be listed: whatever walks the connection
    // or an accessory that holds it, as a dump of it does, does not come across them
    Object.defineProperty(this.connection, 'auth', { value: config.auth, enumerable: false });
  }

  /** Opens the long poll to fhem, which is kept open for as long as homebridge runs. */
  start(listener: ServerListener = {}): void {
    const connection = this.connection;
    if (!connection) {
      return;
    }
    this.#onChanged = listener.changed;
    this.#longpoll = {
      connected: (reopened) => {
        this.#unheard.clear();
        // all that changed until now is in the list that is asked for now
        this.#changes.cancel();
        if (reopened) {
          listener.changed?.();
          return;
        }
        this.#ccuAttempts = 0;
        // two connections to one fhem share its long poll, and fhem is looked at once for both
        if (checkedBy(this.#plugin.state, connection.base_url, this)) {
          this.checkAndSetGenericDeviceType();
        }
        listener.connected?.();
      },
      changed: (change) => {
        if (change.kind === 'defined') {
          this.#unheard.add(change.device);
        } else if (change.kind === 'renamed') {
          this.#unheard.delete(change.device);
          this.#unheard.add(change.to);
        } else if (change.kind === 'deleted') {
          this.#unheard.delete(change.device);
        }
        if (this.#matters(change)) {
          this.log.debug('fhem changed ' + change.device + ' (' + change.kind + '), the devices are listed again');
          this.#changes.changed();
        }
      },
    };
    startLongpoll(this.#plugin.state, connection, this.#longpoll);
  }

  /**
   * Something changed and fhem has been quiet since. With a new device the long poll is opened
   * again first, and its answer has the devices listed: whatever fhem did not tell of the device
   * until then is in the list, and what happens to it later is heard.
   */
  #listChanges(): void {
    if (this.#listing) {
      this.#changes.changed();
    } else if (!this.reachable) {
      // a fhem that is away is listed once it is back
    } else if (this.#unheard.size && this.connection && this.#longpoll) {
      reopenLongpoll(this.#plugin.state, this.connection, this.#longpoll);
    } else {
      this.#onChanged?.();
    }
  }

  /**
   * Has the devices listed again later if HMCCU has not read yet what some of them are, as after a
   * restart of fhem. Without that a light would be missing and a blind could not be moved until
   * something else changes in fhem.
   */
  #awaitCcu(devices: (Jsonlist2Device | null)[]): void {
    clearTimeout(this.#ccuWait);
    this.#ccuWait = undefined;
    const waiting = devices.filter((s) => s !== null && nameOf(s) !== undefined && awaitsCcu(s)).length;
    if (waiting === 0 || this.#ccuAttempts >= CCU_ATTEMPTS) {
      return;
    }
    const pause = CCU_WAIT * 2 ** this.#ccuAttempts++;
    this.log.info('HMCCU has not read from the CCU yet what ' + waiting + ' of the devices are. they are listed again in ' + pause / 1000 + ' seconds.');
    this.#ccuWait = setTimeout(() => {
      this.#listChanges();
    }, pause).unref();
  }

  /** whether the change can make a difference to what the last listing said */
  #matters(change: DefinitionChange): boolean {
    if (this.#listing) {
      // whether the list that is on its way has it can not be told
      return true;
    }
    const listed = this.#listed.get(change.device);
    if (change.kind === 'deleted') {
      return listed !== undefined;
    }
    if (change.kind !== 'attribute') {
      return true;
    }
    if (listed) {
      // a reading can have a name that looks like the event of an attribute
      return !listed.readings.has('a-' + change.attribute) && listed.attributes[change.attribute] !== change.value;
    }
    // an attribute gets a device into the list if the filter asks for it, or a filter in perl does.
    // fhem leaves a device with the attribute ignore out of every filter.
    const { filter } = this;
    return filter === undefined || filter.includes('{') || filter.includes(change.attribute) || change.attribute === 'ignore';
  }

  /** how fetchDevicesNow asks this fhem for its devices. none for a fhem without a server. */
  request(): DevicesRequest | undefined {
    return (
      this.connection && {
        base_url: this.connection.base_url,
        auth: this.connection.auth,
        rejectUnauthorized: this.connection.rejectUnauthorized,
        filter: this.filter,
      }
    );
  }

  /** whether FHEMWEB answers the long poll */
  get reachable(): boolean {
    return this.connection !== undefined && this.#plugin.state.longpoll[this.connection.base_url]?.reachable === true;
  }

  /** runs a command in fhem. see execute in fhem/client.ts. */
  execute(cmd: string, callback?: (result: string) => void, failed?: () => void): void {
    execute(this.#plugin.state, this.log, this.connection as FhemConnection, cmd, callback, failed);
  }

  /**
   * Makes sure fhem knows the homebridgeMapping and genericDeviceType attributes, and looks for
   * the siri device until it is found. Called every time the long poll was opened.
   */
  checkAndSetGenericDeviceType(): void {
    this.log('Checking devices and attributes...');

    this.execute('{AttrVal("global","userattr","")}', (result) => {
      if (!result.match(/(^| )homebridgeMapping\b/)) {
        this.execute('{ addToAttrList( "homebridgeMapping:textField-long" ) }');
        this.log.info('homebridgeMapping attribute created.');
      }

      if (!result.match(/(^| )genericDeviceType\b/)) {
        const cmd = '{addToAttrList( "genericDeviceType:security,ignore,switch,outlet,light,blind,thermometer,thermostat,contact,garage,window,lock" ) }';
        this.execute(cmd, () => {
          this.log.info('genericDeviceType attribute created. give it to the devices the plugin does not recognise.');
        });
      }
    });

    if (this.siri_device !== undefined) {
      return;
    }

    this.execute('jsonlist2 TYPE=siri', (result) => {
      try {
        const d = JSON.parse(result) as { totalResultsReturned: number; Results: { Name: string }[] };
        if (d.totalResultsReturned === 1) {
          this.siri_device = (d.Results[0] as { Name: string }).Name;
          this.log.info('siri device is ' + this.siri_device);
          // the name of this internal is what the siri module of fhem looks for. the name is quoted,
          // as perl reads an unquoted one with a dot in it as two words put together.
          this.execute('{$defs{"' + this.siri_device + '"}->{"homebridge-fhem version"} = "' + version + '"}');
        } else {
          this.log.warn('no siri device found. please define it.');
        }
      } catch {
        this.log.error('failed to parse ' + result);
      }
    });
  }

  /**
   * Asks fhem for the devices of the filter and builds the accessories for them, sorted by name.
   * The accessories of the listing before are given up.
   *
   * When fhem does not list the devices it is asked again, after a pause that grows like the
   * one of the long poll. No empty list is answered instead. A call while fhem is asked already
   * is left to the one under way, and one while it waits to ask again asks at once.
   */
  list(callback: (listing: Listing) => void): void {
    if (this.#retry !== undefined) {
      clearTimeout(this.#retry);
      this.#retry = undefined;
      this.#listing = false;
    }
    if (this.#listing) {
      return;
    }
    this.#listing = true;
    const before = this.#plugin.state.changes();
    this.#fetch((devices) => {
      this.#listing = false;
      // before the readings are taken: they are for the accessories built now
      this.#giveUp();
      this.#takeReadings(devices, before);
      this.#awaitCcu(devices);
      callback(this.#build(devices));
    }, 0);
  }

  /**
   * Asks fhem for the devices again after something changed, while the long poll was open all the
   * time. The accessory of a device whose definition is the same is kept as it is and only takes
   * over the readings that differ. The others are given up and built anew.
   *
   * A call while fhem is asked already is made up for later.
   *
   * @param retry whether a device whose accessory the platform turned down is tried again
   */
  update(callback: (listing: Listing) => void, retry = true): void {
    if (this.#listing) {
      this.#changes.changed();
      return;
    }
    this.#listing = true;
    const { state } = this.#plugin;
    const before = state.changes();
    this.#fetch(
      (listed, took) => {
        this.#listing = false;
        this.#changes.listed(took);

        const devices = listed.filter((s) => nameOf(s) !== undefined) as Jsonlist2Device[];
        const definitions = new Map(devices.map((s) => [s.Internals.NAME, definitionOf(s)]));
        for (const [name, { definition, outcome, accessory }] of this.#listed) {
          const again = outcome === 'duplicate' ? !state.subscriptions.publishedAccessory(name) : outcome === 'published' && !accessory && retry;
          if (definitions.get(name) !== definition || again) {
            accessory?.unsubscribe();
            this.#listed.delete(name);
          }
        }
        this.#takeReadings(listed, before);
        this.#awaitCcu(devices);
        callback(this.#build(listed));
      },
      0,
      'debug',
    );
  }

  /**
   * Brings the cache and the list in line, before accessories are built from the list. An
   * accessory that starts with another value than the cache holds would miss the next event: one
   * that repeats the value of the cache is taken for no change.
   *
   * The readings the plugin knows or follows are taken over from the list, and handed to the
   * characteristics that follow them. One that changed after fhem was asked for the list is newer
   * than the list, which gets it instead.
   *
   * @param before how often each reading had changed when fhem was asked
   */
  #takeReadings(devices: (Jsonlist2Device | null)[], before: ReadonlyMap<string, number>): void {
    const { state } = this.#plugin;
    for (const s of devices) {
      const name = nameOf(s);
      for (const [reading, entry] of Object.entries(s?.Readings ?? {})) {
        const informId = name + '-' + reading;
        const known = state.cache.get(informId);
        if (!entry?.Value || (known === undefined && !state.subscriptions.byInformId[informId])) {
          continue;
        }
        if ((before.get(informId) ?? 0) === state.changesOf(informId)) {
          state.answer(informId, entry.Value);
        } else if (typeof known === 'string' && known !== entry.Value) {
          entry.Value = known;
          entry.Time = new Date((state.cache.changed[informId] ?? 0) * 1000).toISOString();
        }
      }
    }
  }

  /** gives up an accessory of the last listing that the platform does not publish */
  reject(accessory: FhemAccessory): void {
    accessory.unsubscribe();
    for (const listed of this.#listed.values()) {
      if (listed.accessory === accessory) {
        delete listed.accessory;
      }
    }
  }

  /** the accessories for devices fhem listed. the accessories of the listing before are given up. */
  build(devices: (Jsonlist2Device | null)[]): Listing {
    this.#giveUp();
    return this.#build(devices);
  }

  /** gives up the accessories of the last listing */
  #giveUp(): void {
    for (const { accessory } of this.#listed.values()) {
      accessory?.unsubscribe();
    }
    this.#listed.clear();
  }

  /** the accessories for devices fhem listed: the one it has for a device that is still known from the listing before, and new ones for the others */
  #build(devices: (Jsonlist2Device | null)[]): Listing {
    const listing: Listing = { accessories: [], kept: new Set(), devices: new Map() };
    // an entry that is no device, which no fhem should send, sorts first and is reported below
    const sorted = [...devices].sort((a, b) => {
      const x = a?.Name ?? '';
      const y = b?.Name ?? '';
      return x < y ? -1 : x > y ? 1 : 0;
    });
    for (const s of sorted) {
      const name = nameOf(s);
      const known = name === undefined ? undefined : this.#listed.get(name);
      if (name !== undefined && known) {
        listing.devices.set(name, known.outcome);
        if (known.accessory) {
          listing.accessories.push(known.accessory);
          listing.kept.add(known.accessory);
        }
        continue;
      }

      // the plugin changes what it is given
      const definition = name === undefined ? '' : definitionOf(s as Jsonlist2Device);
      const attributes = { ...s?.Attributes };
      const readings = new Set(Object.keys(s?.Readings ?? {}));
      const { accessory, outcome } = this.#accessoryFor(s);
      if (name !== undefined) {
        listing.devices.set(name, outcome);
        this.#listed.set(name, { definition, attributes, readings, outcome, accessory });
      }
      if (accessory) {
        listing.accessories.push(accessory);
      }
    }

    this.identities.save(this.log);
    return listing;
  }

  /**
   * @param callback gets the devices, and how many milliseconds fhem took to list them
   * @param failures how often fhem did not list the devices so far
   * @param level the level a listing that goes well is logged at
   */
  #fetch(callback: (devices: (Jsonlist2Device | null)[], took: number) => void, failures: number, level: 'info' | 'debug' = 'info'): void {
    const state = this.#plugin.state;

    const connection = this.connection;
    if (!connection) {
      callback([], 0);
      return;
    }

    this.log[level]('Fetching FHEM devices...');

    const asked = performance.now();
    const listed: Parameters<typeof fetchDevices>[4] = (err, response, json) => {
      if (!err && response?.statusCode === 200 && json) {
        this.log[level]('got: ' + json.totalResultsReturned + ' results');
        callback(json.totalResultsReturned ? json.Results : [], performance.now() - asked);
      } else {
        this.log.error('There was a problem connecting to FHEM');
        if (err) {
          this.log.error('  ' + describeError(err));
        } else if (response?.statusCode !== 200) {
          this.log.error('  ' + response?.statusCode + ': ' + response?.statusMessage);
        } else {
          this.log.error('  the answer is no list of devices');
        }

        const attempt = failures + 1;
        const pause = retryDelayAfterError(attempt);
        this.log.error('fetching the devices failed for the ' + attempt + '. time, trying again in: ' + pause + 'msec');
        this.#retry = setTimeout(() => {
          this.#retry = undefined;
          this.#fetch(callback, attempt, level);
        }, pause);
      }
    };
    fetchDevices(state, this.log, connection, this.filter, listed, level);
  }

  /**
   * The accessory for a device fhem listed, with its services built, or what kept it from being
   * one. A device the plugin fails on is no accessory: an error that gets out of here ends
   * homebridge, and with it every accessory of every plugin.
   */
  #accessoryFor(s: Jsonlist2Device | null): { accessory?: FhemAccessory; outcome: Outcome } {
    const state = this.#plugin.state;

    let accessory: FhemAccessory;
    try {
      accessory = new FhemAccessory(this, s as Jsonlist2Device, state, (log, target, cmd, answer, failed) => {
        execute(state, log, target as FhemConnection, cmd, answer, failed);
      });
    } catch (error) {
      this.log.error('no accessory created for ' + (s?.Name ?? 'a device without a name') + ': ' + String(error));
      return { outcome: 'failed' };
    }

    if (accessory.skipped !== undefined) {
      this.log.info('no accessory created for ' + s?.Internals.NAME + ' (' + s?.Internals.TYPE + ')');
      return { outcome: accessory.skipped };
    }

    accessory.fhem = this;

    if (!accessory.isInScope('siri')) {
      this.log.info('ignoring ' + accessory.name + ' for siri');
      accessory.unsubscribe();
      return { outcome: 'outOfScope' };
    }

    // the services are built here and not when homebridge asks for them, where an error could not be caught
    try {
      accessory.prepareServices();
    } catch (error) {
      this.log.error('no accessory created for ' + s?.Name + ': ' + String(error));
      accessory.unsubscribe();
      return { outcome: 'failed' };
    }

    return { accessory, outcome: 'published' };
  }
}
