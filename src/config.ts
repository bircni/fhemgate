// the configuration of a FHEM platform in the config.json of homebridge
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import type { Logging, PlatformConfig } from 'homebridge';
import type { HttpAuth } from './fhem/http.ts';

const require = createRequire(import.meta.url);

/** the port of FHEMWEB when the configuration names none */
export const DEFAULT_PORT = 8083;

/** how one fhem is reached and which of its devices are published */
export interface ConnectionConfig {
  /** host name or address of fhem. nothing is published from a connection without it. */
  server?: string;
  /** the port of FHEMWEB, 8083 if not given */
  port?: number | string;
  /** the fhem devspec that selects the devices to publish, e.g. `room=HomeKit`. all devices if not given. */
  filter?: string;
  /** talk https to FHEMWEB. meant to be true or false. */
  ssl?: boolean;
  /** the webname of the FHEMWEB instance, `fhem` if not given */
  webname?: string;
  /** user and password of FHEMWEB */
  auth?: HttpAuth;
  /**
   * Whether the certificate of a FHEMWEB that is reached with https has to be one Node trusts:
   * true for always, false for never. If not given, it has to without `auth` and does not have
   * to with `auth`, as it was in homebridge-fhem.
   */
  rejectUnauthorized?: boolean;
  /** a file with functions that mappings can name, absolute or relative to the storage directory of homebridge */
  jsFunctions?: string;
  /** the scopes this platform serves, separated by commas or as a list. devices are published unless scopes are given and `siri` is not one of them. */
  scope?: unknown;
  /** has no effect any more: fhem is tried for as long as homebridge runs. see connectionFindings. */
  neverTimeout?: boolean;
  /**
   * Whether a mapping may carry the body of a JavaScript function between braces, as
   * reading2homekit or homekit2reading. It may only if this is true: such code comes from the
   * attributes of fhem devices and runs inside homebridge.
   */
  allowInlineFunctions?: boolean;
}

/** a FHEM entry in the config.json of homebridge: the first fhem, more fhem, and what is not about one of them */
export interface FhemPlatformConfig extends PlatformConfig, ConnectionConfig {
  /**
   * More fhem to publish the devices of, each configured like the entry itself. A device that
   * two of them list is published by one of them only, so device names have to differ between them.
   */
  connections?: ConnectionConfig[];
  /**
   * For an installation that comes from homebridge-fhem: the platform name it was configured
   * with, `FHEM` or `homebridge-fhem.FHEM`. The accessories keep the identities HomeKit knows
   * them by, and on the first start their devices are fetched before homebridge publishes the
   * bridge. See docs/migration.md.
   */
  migrateFrom?: string;
  /**
   * The port of a web page that shows what the plugin has cached and who is subscribed to what.
   * 8282 if not given, or 8283 when that is taken. There is no such page with false or 0.
   */
  debugPort?: number | false;
  /** the address the debug page is served on. `127.0.0.1`, this machine only, if not given. `0.0.0.0` opens it to the network. */
  debugHost?: string;
}

/**
 * The fhem of a FHEM entry: the entry itself, unless it names no server and lists connections,
 * and then the connections. Entries of the list that are no object are left out.
 */
export function connectionConfigs(config: FhemPlatformConfig): ConnectionConfig[] {
  const connections: unknown = config.connections;
  const listed = Array.isArray(connections) ? connections.filter((each): each is ConnectionConfig => typeof each === 'object' && each !== null) : [];
  return config.server === undefined && listed.length ? listed : [config, ...listed];
}

/** whether an option that is on unless the configuration says otherwise was switched off: with false, or with text or a number that says so */
export function isSwitchedOff(value: unknown): boolean {
  return value === false || value === 0 || (typeof value === 'string' && ['false', '0'].includes(value.trim().toLowerCase()));
}

/** whether an option that is off unless the configuration says otherwise was switched on: with true, or with text or a number that says so */
export function isSwitchedOn(value: unknown): boolean {
  return value === true || value === 1 || (typeof value === 'string' && ['true', '1'].includes(value.trim().toLowerCase()));
}

/** an option that is true, false or not given, with text and numbers that say false taken as false and anything else as true */
export function optionalSwitch(value: unknown): boolean | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  return !isSwitchedOff(value);
}

/**
 * Whether the configuration asks for https. `ssl` is meant to be true or false. Text that says
 * true is taken for it with a warning, anything else that is no boolean counts as false.
 */
function wantsSsl(ssl: unknown, log: Logging): boolean {
  if (typeof ssl === 'boolean' || !ssl) {
    return Boolean(ssl);
  }

  const text = (typeof ssl === 'string' ? ssl : JSON.stringify(ssl)).trim().toLowerCase();
  if (text === 'true' || text === '1') {
    log.warn('config: value for ssl has to be boolean. taking ' + JSON.stringify(ssl) + ' as true.');
    return true;
  }

  log.error('config: value for ssl has to be boolean. taking ' + JSON.stringify(ssl) + ' as false.');
  return false;
}

/** what a whole address pasted into `server` says besides the host */
interface ServerParts {
  host: string;
  https?: boolean;
  port?: string;
  path?: string;
}

/**
 * Takes `server` apart when it is more than a host: a scheme, a port or a path pasted along are
 * taken off with a warning, and an ipv6 address gets the brackets an url needs.
 */
function serverParts(server: unknown, log: Logging): ServerParts {
  const given = String(server).trim();
  const parts: ServerParts = { host: given };

  const scheme = /^https?:\/\//i.exec(parts.host)?.[0];
  if (scheme) {
    parts.https = scheme.toLowerCase() === 'https://';
    parts.host = parts.host.slice(scheme.length);
  }

  const slash = parts.host.indexOf('/');
  if (slash >= 0) {
    parts.path = parts.host.slice(slash + 1).replace(/\/+$/, '');
    parts.host = parts.host.slice(0, slash);
  }

  // a host with one colon, or an address in brackets, followed by a port
  const port = /^(?<host>\[[^\]]*\]|[^:]*):(?<port>\d+)$/.exec(parts.host)?.groups;
  if (port?.host !== undefined && port.port !== undefined) {
    parts.host = port.host;
    parts.port = port.port;
  }

  if (parts.host !== given) {
    log.warn('config: value for server has to be a host name or address. taking ' + JSON.stringify(parts.host) + ' of ' + JSON.stringify(given) + '.');
  }

  // an ipv6 address on its own
  if (parts.host.includes(':') && !parts.host.startsWith('[')) {
    parts.host = '[' + parts.host + ']';
  }

  return parts;
}

/** the url of FHEMWEB for the configuration */
export function baseUrl(config: ConnectionConfig, log: Logging): string {
  const server = serverParts(config.server, log);

  let base_url = 'http://';
  if (config.ssl === undefined && server.https !== undefined ? server.https : wantsSsl(config.ssl, log)) {
    base_url = 'https://';
  }
  base_url += server.host + ':' + String(config.port || server.port || DEFAULT_PORT);

  if (config.webname) {
    base_url += '/' + config.webname;
  } else {
    base_url += '/' + (server.path || 'fhem');
  }

  return base_url;
}

/** loads the jsFunctions file. answers undefined, after logging why, if it can not be loaded. */
export function loadJsFunctions(file: string, storagePath: string, log: Logging): unknown {
  try {
    // isAbsolute knows the drive letters and unc paths of windows as well
    return require(isAbsolute(file) ? file : join(storagePath, file));
  } catch (err) {
    log.error('  jsFunctions: ' + String(err));
    return undefined;
  }
}
