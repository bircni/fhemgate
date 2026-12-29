import util from 'node:util';
import type { Characteristic, Service } from '@homebridge/hap-nodejs';
import type { Logging } from 'homebridge';
import { detectMappings, reviseMappings, type Detection } from '../devices/detect.ts';
import { deviceIdentity } from '../devices/identity.ts';
import { identityKey, type IdentityStore } from '../devices/identityStore.ts';
import type { Jsonlist2Device } from '../devices/types.ts';
import { COMMAND_TIMEOUT } from '../fhem/client.ts';
import { prepareMappings } from '../mapping/compile.ts';
import { parseHomebridgeMapping } from '../mapping/parser.ts';
import { commandFor } from '../mapping/toFhem.ts';
import { reading2homekit } from '../mapping/toHomekit.ts';
import { isNocache, type CharacteristicClass, type HomekitValue, type Mapping, type Mappings, type PreparedMapping } from '../mapping/types.ts';
import type { PluginState } from '../state/pluginState.ts';
import type { MappedCharacteristic } from '../state/subscriptions.ts';
import { looselyEqual } from '../util/loose.ts';
import { CustomUUIDs } from './customCharacteristics.ts';
import type { HistoryService } from './history.ts';
import { createServices } from './services.ts';

/**
 * sends a command to fhem and hands the answer to the callback. the callback is not called when
 * fhem can not be reached or refuses the command: failed is called then.
 */
export type Execute = (log: Logging, connection: unknown, cmd: string, callback?: (result: string) => void, failed?: () => void) => void;

/** a read of a reading that was sent to fhem and is not answered yet, see #ask */
interface PendingRead {
  /** the callers that wait for the answer, with how many changes the reading had when each asked */
  waiters: { before: number; answered: (value: string | undefined, newer: boolean) => void }[];
  /** when it was sent, in milliseconds since the epoch */
  since: number;
  /** a read that waited for it already logged that fhem did not answer in time */
  reportedSlow: boolean;
}

/** answers a read of a characteristic: with an error, or with undefined and the value */
export type QueryCallback = (error?: unknown, value?: HomekitValue) => void;

/** what an accessory takes from the platform it belongs to */
export interface AccessoryPlatform {
  log: Logging;
  /** the connection to fhem commands are sent over */
  connection?: unknown;
  /** the functions of the jsFunctions file */
  jsFunctions?: unknown;
  /** true if mappings may carry JavaScript */
  allowInlineFunctions?: boolean;
  /** what each device was first published as. without it a device is what is worked out for it now. */
  identities?: IdentityStore;
}

/**
 * Milliseconds fhem has to answer a read of a characteristic before HomeKit is answered without
 * it. homebridge calls a plugin slow that takes three seconds, and HomeKit shows the whole
 * accessory as not responding soon after.
 */
export const QUERY_TIMEOUT = 2000;

/** characters of the answer to a refused command that are logged: fhem lists every command the device has */
const LOGGED_ANSWER = 200;

/** milliseconds in which fhem is asked at most once for a reading that HomeKit reads from the cache */
export const READ_REFRESH_INTERVAL = 60 * 1000;

/** milliseconds after a tap switched a light on in which more values are taken for a slider that is moved */
export const SLIDER_PAUSE = 2000;

/**
 * Why a device fhem listed is no accessory: listed twice, without readings or attributes, left
 * out on purpose (`ignored`), or nothing was recognised of it (`undetected`).
 */
export type Skipped = 'duplicate' | 'noReadings' | 'noAttributes' | Exclude<Detection, 'detected'>;

/** a service with the name it was created under, which the plugin keeps at the service */
export type NamedService = Service & { service_name?: string };

/** the genericDeviceType values and the HomeKit services they stand for */
const serviceNameOfGenericDeviceType: Record<string, string | null | undefined> = {
  ignore: null,
  security: 'SecuritySystem',
  switch: 'Switch',
  outlet: 'Outlet',
  light: 'Lightbulb',
  blind: 'WindowCovering',
  contact: 'ContactSensor',
  motion: 'MotionSensor',
  presence: 'OccupancySensor',
  smoke: 'SmokeSensor',
  leak: 'LeakSensor',
  thermometer: 'TemperatureSensor',
  thermostat: 'Thermostat',
  garage: 'GarageDoorOpener',
  window: 'Window',
  lock: 'LockMechanism',
};

// the names HAP-NodeJS had for some services and characteristics before its version 2. existing
// homebridgeMapping attributes use them, so they stay known.
const renamedServices: Record<string, string | undefined> = {
  BatteryService: 'Battery',
  Slat: 'Slats',
  Label: 'ServiceLabel',
  Relay: 'CloudRelay',
  TunneledBTLEAccessoryService: 'Tunnel',
  CameraEventRecordingManagement: 'CameraRecordingManagement',
};
const renamedCharacteristics: Record<string, string | undefined> = {
  LabelIndex: 'ServiceLabelIndex',
  LabelNamespace: 'ServiceLabelNamespace',
  PairingPairings: 'ListPairings',
  SelectedStreamConfiguration: 'SelectedRTPStreamConfiguration',
};

/** the class HAP-NodeJS has under the name, or under the name it gave it since */
function classOfName(classes: Record<string, unknown>, renamed: Record<string, string | undefined>, name: string): { name: string; found: unknown } {
  const current = Object.hasOwn(renamed, name) ? renamed[name] : undefined;
  if (classes[name] === undefined && current !== undefined) {
    return { name: current, found: classes[current] };
  }
  return { name, found: classes[name] };
}

/**
 * One fhem device as a HomeKit accessory. homebridge asks it for its services once and from
 * then on talks to the characteristics of those.
 *
 * An accessory that was created for a device that is not to be published says why in
 * `skipped`. The platform does not hand such an accessory to homebridge.
 */
export class FhemAccessory {
  declare log: Logging;
  declare connection: unknown;
  declare jsFunctions: unknown;

  /** what the device is: a genericDeviceType value or the name of a HomeKit service */
  declare service_name?: string;
  /** why the device was turned down when the accessory was made for it. the platform may still leave out one that was not. */
  declare skipped?: Skipped;
  declare mappings: Mappings;
  /** the HomeKit category of the accessory, if the homebridgeMapping attribute names one */
  declare category?: number;

  /** the name homebridge uses for the accessory */
  declare name?: string;
  declare fuuid?: string;
  declare alias?: string;
  declare siriName?: string;
  /** the name of the device in fhem */
  declare device?: string;
  /** the fhem module of the device */
  declare type?: string;
  declare model?: string;
  declare PossibleSets?: string;
  declare room?: string;
  declare serial?: string;
  /** homebridge makes the uuid of the accessory from this */
  declare uuid_base?: string;
  declare displayName?: string;

  /** the platform the accessory belongs to, set by the platform */
  declare fhem?: { scope?: unknown };
  declare historyService?: HistoryService;
  /** the commands that wait to be sent, by the reading id and the characteristic of their mapping */
  declare delayed_timers?: Record<string, ReturnType<typeof setTimeout>>;
  /** set once the history was saved for the shutdown of homebridge */
  declare shutdown?: boolean;

  readonly #state: PluginState;
  /** the url of the FHEMWEB of the connection, none for an accessory of no fhem the plugin talks to */
  get #baseUrl(): string | undefined {
    return (this.connection as { base_url?: string } | undefined)?.base_url;
  }
  readonly #execute: Execute;
  #services?: Service[];
  /** when fhem was last asked for a reading that is cached, by the id of the reading */
  readonly #refreshed = new Map<string, number>();
  /** sends a command that waits right away, by the id in delayed_timers */
  readonly #waiting = new Map<string, () => void>();
  /** when `On` last sent the commands that waited, in milliseconds since the epoch */
  #sentWaiting = -Infinity;
  /** how many commands HomeKit had sent */
  #commands = 0;
  /** the reads sent to fhem that are not answered yet, by the id of the reading and the command */
  readonly #pending = new Map<string, PendingRead>();

  constructor(platform: AccessoryPlatform, s: Jsonlist2Device, state: PluginState, execute: Execute) {
    this.#state = state;
    this.#execute = execute;

    this.log = platform.log;
    this.connection = platform.connection;
    this.jsFunctions = platform.jsFunctions;

    if (state.subscriptions.publishedAccessory(s.Internals.NAME)) {
      this.log.warn(s.Internals.NAME + ' is already published');
      this.skipped = 'duplicate';
      return;
    }

    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- fhem does report devices without them
    if (!s.Readings) {
      this.log.error('ignoring ' + s.Internals.NAME + ' (' + s.Internals.TYPE + ') without readings');
      this.skipped = 'noReadings';
      return;
    }
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- as above
    if (!s.Attributes) {
      this.log.error('ignoring ' + s.Internals.NAME + ' (' + s.Internals.TYPE + ') without attributes');
      this.skipped = 'noAttributes';
      return;
    }

    if (looselyEqual(s.Attributes.disable, 1)) {
      this.log.info(s.Internals.NAME + ' is disabled');
      // and is published all the same
    }

    const detection = detectMappings(this, s, state);
    if (detection !== 'detected') {
      this.skipped = detection;
      return;
    }

    // a detected command is listed by the device. one the attribute gave need not be.
    const detectedTargetCmd = (this.mappings.TargetTemperature as Mapping | undefined)?.cmd;
    this.fromHomebridgeMapping(s.Attributes.homebridgeMapping);
    const targetCmd = (this.mappings.TargetTemperature as Mapping | undefined)?.cmd;
    this.log.debug('mappings for ' + s.Internals.NAME + ': ' + util.inspect(this.mappings));

    // the one line every device gets at the usual log level. the rest is there with debug logging.
    this.log(s.Internals.NAME + ' is ' + this.service_name);

    reviseMappings(this, s, targetCmd !== undefined && targetCmd !== detectedTargetCmd);

    this.#logMappings(s);

    const identities = platform.identities;
    const baseUrl = this.#baseUrl;
    Object.assign(
      this,
      deviceIdentity(
        s,
        this.mappings,
        identities && ((computed) => identities.resolve(identityKey(baseUrl, s.Internals.NAME, s.Internals.FUUID), computed, this.log)),
      ),
    );

    prepareMappings(this, s, {
      characteristics: state.hap.Characteristic as unknown as Record<string, unknown>,
      cached: state.cache.values,
      changed: state.cache.changed,
      update: (informId, value) => {
        state.update(informId, value);
      },
      reading2homekit: reading2homekit,
      allowInlineFunctions: platform.allowInlineFunctions,
    });
  }

  #logMappings(s: Jsonlist2Device): void {
    this.log.debug(s.Internals.NAME + ' has');
    for (const characteristic_type in this.mappings) {
      const entry = this.mappings[characteristic_type];
      const mappings = (Array.isArray(entry) ? entry : [entry]) as Mapping[];

      for (const mapping of mappings) {
        let reading = (mapping.device ? mapping.device + '.' : '') + mapping.reading;
        if (mapping.reading === undefined && mapping.default !== undefined) {
          reading = 'default ' + mapping.default;
        }
        if (characteristic_type === 'On') {
          this.log.debug('  ' + characteristic_type + ' [' + reading + ';' + mapping.cmdOn + ',' + mapping.cmdOff + ']');
        } else if (characteristic_type === 'Hue' || characteristic_type === 'Saturation') {
          this.log.debug('  ' + characteristic_type + ' [' + reading + ';' + mapping.cmd + ';0-' + mapping.max + ']');
        } else if (characteristic_type === 'history') {
          this.log.debug('  ' + characteristic_type + ' [' + (mapping.type ? mapping.type : 'thermo') + ';' + (mapping.size ? mapping.size : 1024) + ']');
        } else if (mapping.name) {
          if (characteristic_type === CustomUUIDs.Volume) {
            this.log.debug('  Custom ' + mapping.name + ' [' + reading + ';' + (isNocache(mapping) ? 'not cached' : 'cached') + ']');
          } else {
            this.log.debug('  Custom ' + mapping.name + ' [' + reading + ']');
          }
        } else {
          this.log.debug('  ' + characteristic_type + ' [' + reading + ']');
        }
      }
    }
  }

  /**
   * Makes the characteristic follow the reading of the mapping. Given the id of a reading instead
   * of a mapping, the reading is only kept in the cache.
   */
  subscribe(mapping: PreparedMapping | string | undefined, characteristic?: Characteristic): void {
    if (typeof mapping === 'object') {
      mapping.characteristic = characteristic;

      if (characteristic) {
        (characteristic as MappedCharacteristic).FHEM_mapping = mapping;
      }

      // a mapping with only a default has no reading to follow
      if (mapping.informId !== undefined) {
        this.#state.subscriptions.subscribe(this, mapping.informId, characteristic, mapping);
      }
    } else {
      this.#state.subscriptions.subscribe(this, mapping as string, characteristic);
    }
  }

  /**
   * Ends what subscribe started for the mapping, or the id of a reading, and the characteristic.
   * Without a mapping every subscription of the accessory ends.
   */
  unsubscribe(mapping?: PreparedMapping | string, characteristic?: Characteristic): void {
    if (mapping === undefined) {
      this.#state.subscriptions.unsubscribeAll(this);
    } else if (typeof mapping === 'object') {
      mapping.characteristic = characteristic;

      if (characteristic) {
        (characteristic as MappedCharacteristic).FHEM_mapping = mapping;
      }

      this.#state.subscriptions.unsubscribe(this, mapping.informId as string, characteristic);
    } else {
      this.#state.subscriptions.unsubscribe(this, mapping, characteristic);
    }
  }

  fromHomebridgeMapping(homebridgeMapping: string | undefined): void {
    // the types declare the categories as a const enum, which can not be handed on as a value.
    // HAP-NodeJS does export the object.
    const { Categories } = this.#state.hap as unknown as { Categories?: Record<string, number | string | undefined> };
    parseHomebridgeMapping(this, homebridgeMapping, Categories);
  }

  /** sends the command for the value after the delay, unless another value for the characteristic arrives before */
  delayed(mapping: PreparedMapping, value: unknown, delay?: number | boolean): void {
    this.delayed_timers ??= {};

    let milliseconds = typeof delay !== 'number' ? 1000 : delay;
    if (milliseconds < 500) {
      milliseconds = 500;
    }

    // two characteristics can follow the same reading, like the position and the tilt of a
    // blind. each has its own command waiting, so the reading alone does not tell them apart.
    const pending = mapping.informId + ' ' + mapping.characteristic_type + (mapping.subtype ? '(' + mapping.subtype + ')' : '');
    const timer = this.delayed_timers[pending];
    if (timer) {
      clearTimeout(timer);
    }

    this.log.info(this.name + ' delaying command ' + mapping.characteristic_type + ' with value ' + String(value));
    const send = () => {
      clearTimeout(this.delayed_timers?.[pending]);
      delete this.delayed_timers?.[pending];
      this.#waiting.delete(pending);
      // nothing is there to catch what a timer throws: homebridge would stop
      try {
        this.command(mapping, value);
      } catch (error) {
        this.log.error(this.name + ': no command sent for ' + mapping.characteristic_type + ' with value ' + String(value) + ': ' + String(error));
      }
    };
    this.#waiting.set(pending, send);
    this.delayed_timers[pending] = setTimeout(send, milliseconds);
  }

  /**
   * HomeKit switches a light on that is off, and set its brightness right before: it does both for
   * a tap on a dimmed light. The brightness switches the light on and is sent without the wait,
   * which is there for the slider. While that is moved more values follow, and those wait again.
   *
   * @returns whether that switched the light on, so that `On` has nothing left to do
   */
  #sendWaiting(mapping: PreparedMapping | string, value: unknown): boolean {
    const switchesOn = typeof mapping === 'object' && mapping.characteristic_type === 'On' && Boolean(value) && !mapping.cached;
    if (!switchesOn || this.#waiting.size === 0 || Date.now() - this.#sentWaiting < SLIDER_PAUSE) {
      return false;
    }
    this.#sentWaiting = Date.now();
    for (const send of this.#waiting.values()) {
      send();
    }
    return true;
  }

  /** sends the fhem command for a value HomeKit wrote. see commandFor. */
  command(mapping: PreparedMapping | string, value?: unknown): void {
    if (this.#sendWaiting(mapping, value)) {
      return;
    }
    const command = commandFor(this, mapping, value);
    if (command === undefined) {
      return;
    }

    const count = ++this.#commands;
    const { informId, readingWhenOn } = typeof mapping === 'object' ? mapping : {};
    this.execute(command, (refused) => {
      // fhem answers a set command it took with nothing, and one it did not take with the reason
      if (refused.trim()) {
        const reason = refused.length > LOGGED_ANSWER ? refused.slice(0, LOGGED_ANSWER) + '...' : refused;
        this.log.warn(this.name + ': fhem answered "' + command + '" with: ' + reason);
        return;
      }
      if (!value || informId === undefined || readingWhenOn === undefined) {
        return;
      }
      // what HomeKit asked for since is newer
      if (count === this.#commands && this.#waiting.size === 0) {
        this.#state.update(informId, readingWhenOn);
      }
    });
  }

  execute(cmd: string, callback?: (result: string) => void, failed?: () => void): void {
    this.#execute(this.log, this.connection, cmd, callback, failed);
  }

  /**
   * Whether the fhem of the accessory answers. HomeKit is told that the device does not respond
   * while it does not: a value from before could be wrong by now, and a command would be lost.
   * An accessory of no fhem the plugin talks to is taken for reachable.
   */
  isReachable(): boolean {
    const url = this.#baseUrl;
    return url === undefined || this.#state.longpoll[url]?.reachable === true;
  }

  /**
   * The value of the characteristic of the mapping: from the cache of the mapping, or from fhem
   * for a mapping that is not cached. Answers the callback, and returns the value if it was cached.
   *
   * Given the name of a reading of the device instead of a mapping, fhem is asked for it and the
   * callback gets the text of the reading.
   */
  query(target: PreparedMapping | string, callback?: QueryCallback): HomekitValue | undefined {
    const mapping = typeof target === 'object' ? target : undefined;
    let device = this.device;
    let reading: string | undefined;

    if (mapping) {
      if (mapping.device) {
        device = mapping.device;
      }
      if (mapping.reading) {
        reading = mapping.reading;
      }
    } else {
      reading = target as string;
    }

    if (reading === undefined && mapping?.default === undefined) {
      if (callback !== undefined) {
        callback(1);
      }
      return undefined;
    }

    if (reading === undefined) {
      // only a default: there is no reading to ask fhem for
      const value = mapping?.cached ?? mapping?.default;
      if (callback !== undefined) {
        callback(undefined, value);
      }
      return value;
    }

    const informId = mapping ? (mapping.informId as string) : device + '-' + reading;

    this.log.debug('query: ' + (mapping ? (mapping.name ? mapping.name : mapping.characteristic_type) : reading) + ' for ' + informId);
    const cached = mapping?.cached;
    const cmd = '{ReadingsVal("' + device + '","' + reading + '","")}';

    if (mapping && cached !== undefined && !isNocache(mapping)) {
      let defined: string | undefined = undefined;
      if (mapping.homekit2name !== undefined) {
        defined = mapping.homekit2name[cached as unknown as string];
        if (defined === undefined) {
          defined = '???';
        }
      }

      mapping.log.debug('  cached: ' + cached + ' (as ' + typeof cached + (defined ? '; means ' + defined : '') + ')');

      if (callback !== undefined) {
        callback(undefined, cached);
        this.#refresh(informId, cmd);
      }
      return cached;
    } else {
      this.log.debug('  not cached');
    }

    // HomeKit is not left waiting when fhem takes its time: it gets the value last seen, or an
    // error if there never was one, and the answer of fhem is published when it comes
    if (callback === undefined) {
      this.#askInBackground(informId, cmd);
      return undefined;
    }

    let timedOut = false;
    let read: PendingRead | undefined = undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      const slow = 'query: no answer from fhem for ' + informId + ' within ' + QUERY_TIMEOUT / 1000 + ' seconds';
      if (cached !== undefined) {
        this.log.debug(slow + ', answering with the last value');
        callback(undefined, cached);
      } else {
        // two characteristics of a reading wait for the one read: it is logged once
        if (read?.reportedSlow) {
          this.log.debug(slow);
        } else {
          this.log.error(slow);
        }
        if (read) {
          read.reportedSlow = true;
        }
        callback(this.#state.hap.HAPStatus.OPERATION_TIMED_OUT);
      }
    }, QUERY_TIMEOUT);

    read = this.#ask(informId, cmd, (value, newer) => {
      clearTimeout(timer);
      if (value === undefined && !newer) {
        // a read asked fhem, which no longer has the reading: what the plugin knew of it is gone,
        // so that no later read falls back to it. a background check of a cached value does not
        // forget it, as fhem answers the same for a reading whose value is empty.
        this.#state.forget(informId, mapping);
      }
      if (timedOut) {
        // the read was answered meanwhile: this is an answer nobody waits for any more
        this.#takeInBackground(informId, value, newer);
        return;
      }

      // the read that waited gets the value as its answer, so HomeKit is not told again
      if (!newer && value !== undefined) {
        this.#state.answerRead(informId, value);
      }
      const latest = newer ? this.#state.cache.get(informId) : value;
      // when fhem has no such reading, the default of the mapping: not a value it had before,
      // which would hide that the reading is gone. without a mapping there is nothing to convert.
      const answer = latest === undefined ? (mapping ? mapping.default : '') : mapping ? reading2homekit(mapping, latest) : latest;
      if (answer === undefined) {
        callback(1);
      } else {
        callback(undefined, answer as HomekitValue);
      }
    });
    return undefined;
  }

  /**
   * Asks fhem for a reading. The answer is undefined when fhem has no such reading: it answers
   * with nothing then. It is newer when the reading changed
   * while fhem was asked, by an event or a value the plugin set itself: see changesOf.
   *
   * A reading that fhem is already being asked for is not asked for again: the caller gets the
   * answer to that read. Several characteristics often show one reading, and HomeKit reads them
   * together. When fhem does not answer, nobody is called, and the next read asks again. A read
   * that was neither answered nor failed within COMMAND_TIMEOUT is not waited for any more.
   */
  #ask(informId: string, cmd: string, answered: (value: string | undefined, newer: boolean) => void): PendingRead {
    const key = informId + '\u0000' + cmd;
    const waiter = { before: this.#state.changesOf(informId), answered };
    const pending = this.#pending.get(key);
    if (pending !== undefined && Date.now() - pending.since < COMMAND_TIMEOUT) {
      pending.waiters.push(waiter);
      return pending;
    }

    const read: PendingRead = { waiters: [waiter], since: Date.now(), reportedSlow: false };
    this.#pending.set(key, read);
    const done = () => {
      if (this.#pending.get(key) === read) {
        this.#pending.delete(key);
      }
    };
    this.execute(
      cmd,
      (result) => {
        done();
        this.log.debug('  value: ' + result);
        const changes = this.#state.changesOf(informId);
        for (const waiting of read.waiters) {
          waiting.answered(result === '' ? undefined : result, changes !== waiting.before);
        }
      },
      done,
    );
    return read;
  }

  /** asks fhem for a reading nobody waits for, see #takeInBackground */
  #askInBackground(informId: string, cmd: string): void {
    this.#ask(informId, cmd, (value, newer) => {
      this.#takeInBackground(informId, value, newer);
    });
  }

  /**
   * Takes an answer nobody waits for like any value of fhem: not when it is none, and not when an
   * event arrived meanwhile. A characteristic that tells of the presses of a button is not told
   * of it.
   */
  #takeInBackground(informId: string, value: string | undefined, newer: boolean): void {
    if (!newer && value !== undefined) {
      this.#state.answer(informId, value);
    }
  }

  /**
   * Asks fhem for a reading whose cached value was just handed to HomeKit, and takes over what
   * it answers if that differs. The events of the long poll keep the cache current, so this
   * only matters when one was missed, and a reading is asked for at most once in
   * READ_REFRESH_INTERVAL however often HomeKit reads it.
   */
  #refresh(informId: string, cmd: string): void {
    const now = Date.now();
    const last = this.#refreshed.get(informId);
    if (last !== undefined && now - last < READ_REFRESH_INTERVAL) {
      return;
    }
    this.#refreshed.set(informId, now);
    this.#askInBackground(informId, cmd);
  }

  isInRoom(room: string | undefined): boolean {
    if (!room) {
      return false;
    }
    if (!this.room) {
      return false;
    }
    if (this.room.toLowerCase() === room) {
      return true;
    }
    if (this.room.toLowerCase().match('(^|,)(' + room + ')(,|$)')) {
      return true;
    }
    return false;
  }

  isOfType(type: string | undefined): boolean {
    if (!type) {
      return false;
    }
    if (this.service_name === type) {
      return true;
    }
    return false;
  }

  /** whether the accessory is meant for the scope, e.g. `siri`. it is unless the platform names scopes without it. */
  isInScope(scope: string): boolean {
    if (this.fhem === undefined) {
      return true;
    }
    const scopes = this.fhem.scope;
    if (typeof scopes !== 'string' && !Array.isArray(scopes)) {
      return true;
    }

    // "alexa, siri" and "Siri" name siri as well, and an empty scope names none, as no scope does
    const named = (typeof scopes === 'string' ? scopes.split(',') : scopes).map((entry) => String(entry).trim().toLowerCase()).filter((entry) => entry !== '');
    if (named.length === 0) {
      return true;
    }

    return named.includes(scope.toLowerCase());
  }

  /** a new service for a genericDeviceType value or the name of a HomeKit service. undefined if there is no such service. */
  serviceOfName(service_name: string | undefined, subtype?: string): NamedService | undefined {
    const translated = serviceNameOfGenericDeviceType[service_name as string];
    const given = translated !== undefined ? translated : service_name;

    const services = this.#state.hap.Service as unknown as Record<string, unknown>;
    const { name: serviceName, found: serviceClass } = classOfName(services, renamedServices, given as string);
    if (typeof serviceClass === 'function') {
      let name = this.siriName;
      if (subtype) {
        name = subtype + ' - ' + this.siriName;
      }

      this.log.debug('  ' + serviceName + ' service for ' + this.name + (subtype ? ' (' + subtype + ')' : ''));
      const service = new (serviceClass as new (name?: string, subtype?: string) => NamedService)(name, subtype ? subtype : '');
      service.service_name = serviceName;
      return service;
    }

    if (serviceClass === undefined) {
      this.log.error(this.name + ': service name ' + serviceName + ' unknown');
    }

    return undefined;
  }

  /** the HomeKit characteristic class for the key of a mapping, `<service>#<characteristic>` or the characteristic alone */
  characteristicOfName(name: string): CharacteristicClass | undefined {
    const parts = name.split('#');
    const characteristicName = parts[1] ? parts[1] : name;

    const characteristics = this.#state.hap.Characteristic as unknown as Record<string, unknown>;
    const characteristic = classOfName(characteristics, renamedCharacteristics, characteristicName).found;
    if (typeof characteristic === 'function') {
      return characteristic as CharacteristicClass;
    }

    return undefined;
  }

  /** like serviceOfName, with a switch for a name there is no service for */
  createDeviceService(service_name: string | undefined, subtype?: string): NamedService {
    let name = this.siriName;
    if (subtype) {
      name = subtype + ' - ' + this.siriName;
    }

    const service = this.serviceOfName(service_name, subtype);
    if (typeof service === 'object') {
      return service;
    }

    this.log.debug('  switch service (default) for ' + this.name + ' (' + subtype + ')');
    return new this.#state.hap.Service.Switch(name, subtype);
  }

  /**
   * HomeKit asks the accessory to show which one it is. Only a light does, by blinking: toggled
   * twice, a garage door would move, and whatever a switch or an outlet feeds would lose its power.
   */
  identify(callback: () => void): void {
    this.log('[' + this.name + '] identify requested!');
    const service = this.service_name as string;
    const isLight = (serviceNameOfGenericDeviceType[service] ?? service) === 'Lightbulb';
    if ((isLight || this.type === 'HUEDevice') && (this.PossibleSets as string).match(/(^| )toggle\b/)) {
      this.command('identify');
    }
    callback();
  }

  /** builds the services before homebridge asks for them, so that whoever calls can deal with a device they can not be built for */
  prepareServices(): void {
    this.#services = createServices(this, this.#state);
  }

  /** the services homebridge publishes for the accessory: the prepared ones, or a new set */
  getServices(): Service[] {
    return this.#services ?? createServices(this, this.#state);
  }
}
