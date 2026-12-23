// the connection to one fhem and the commands that are sent over it
import type { Logging } from 'homebridge';
import type { Jsonlist2Device } from '../devices/types.ts';
import type { PluginState } from '../state/pluginState.ts';
import { getText, type GetOptions, type HttpAuth, type HttpResponse } from './http.ts';
import { commandUrl, devicesUrl, withoutToken } from './protocol.ts';

/** where one fhem is reached and how */
export interface FhemConnection {
  /** the url of FHEMWEB: `http[s]://<server>:<port>/<webname>` */
  base_url: string;
  log: Logging;
  /** user and password for FHEMWEB */
  auth?: HttpAuth;
  /**
   * Whether the certificate of the server has to be one Node trusts. Without a value it has to
   * unless user and password are configured.
   */
  rejectUnauthorized?: boolean;
}

/** how the long poll to one fhem is doing */
export interface ConnectionStatus {
  /** a long poll is open or being opened */
  connected?: boolean;
  /** FHEMWEB answered the long poll that is open. false while it is being opened, and after it ended or failed. */
  reachable?: boolean;
  connects: number;
  /** how often in a row the long poll ended or failed */
  disconnects: number;
  /** bytes received on the current connection, and since homebridge started */
  received?: number;
  received_total: number;
  /** how often in a row the long poll was opened again because nothing arrived on it while fhem answered */
  reopened_silent?: number;
  /** when the last event for a subscribed reading arrived, in milliseconds since the epoch */
  last_event_time?: number;
}

/** what jsonlist2 answers */
export interface DeviceList {
  Results: Jsonlist2Device[];
  totalResultsReturned: number;
}

/**
 * What every request to the fhem of the connection is sent with.
 *
 * The certificate of the server is checked when the connection says so, and not checked when
 * it says not to. When it says nothing, the certificate is not checked if user and password are
 * configured, and checked if they are not. That is how it was in homebridge-fhem: it sends the
 * password to whoever answers, so a connection with a password should ask for the check.
 */
export function requestOptions(connection: Pick<FhemConnection, 'auth' | 'rejectUnauthorized'>): GetOptions {
  const options: GetOptions = {};
  if (connection.auth) {
    options.auth = connection.auth;
  }
  if (connection.rejectUnauthorized === false || (connection.rejectUnauthorized === undefined && connection.auth)) {
    options.insecure = true;
  }
  return options;
}

/**
 * Milliseconds fhem has to answer a command. A fhem that takes the connection and never answers
 * would keep it open for ever, and the command would never be reported as failed.
 */
export const COMMAND_TIMEOUT = 30_000;

/**
 * Milliseconds fhem has to list its devices. After that the list is asked for again, as after
 * any other failure. jsonlist2 of a large installation on a slow machine takes some seconds.
 */
export const DEVICE_LIST_TIMEOUT = 60_000;

/**
 * Runs a command in fhem. The callback gets the answer without line breaks. It is not called
 * when fhem can not be reached, refuses the command or does not answer within COMMAND_TIMEOUT,
 * which is logged, and failed is called instead.
 *
 * A fhem that was restarted has a new csrf token, and refuses a command with the old one with
 * 400. FHEMWEB hands out its token with that answer too, so the command is sent once more with
 * it, instead of failing until the long poll is open again and has the new token.
 */
export function execute(
  state: PluginState,
  log: Logging,
  connection: FhemConnection,
  cmd: string,
  callback?: (result: string) => void,
  failed?: () => void,
): void {
  send(state, log, connection, cmd, callback, failed, true);
}

function send(
  state: PluginState,
  log: Logging,
  connection: FhemConnection,
  cmd: string,
  callback: ((result: string) => void) | undefined,
  failed: (() => void) | undefined,
  retry: boolean,
): void {
  const sent = state.csrfToken[connection.base_url];
  const url = commandUrl(connection.base_url, cmd, sent);
  const shown = withoutToken(url);
  log.debug('  executing: ' + shown);

  getText(url, { ...requestOptions(connection), gzip: true, timeout: COMMAND_TIMEOUT }, (err, response, result) => {
    if (err || !response) {
      unreached(state, log, connection.base_url, 'There was a problem connecting to FHEM (' + shown + '):' + describeError(err as Error));
      failed?.();
      return;
    }

    reachedAgain(state, log, connection.base_url);
    const token = rememberCsrfToken(state, connection.base_url, response);
    if (retry && response.statusCode === 400 && token && token !== sent) {
      log.debug('  fhem has a new csrf token, sending the command again');
      send(state, log, connection, cmd, callback, failed, false);
      return;
    }

    if (response.statusCode === 200) {
      callback?.((result as string).replace(/[\r\n]/g, ''));
    } else {
      log('There was a problem connecting to FHEM (' + shown + ').');
      log('  ' + response.statusCode + ': ' + response.statusMessage);
      failed?.();
    }
  });
}

/**
 * Logs a command that did not reach fhem. When fhem is gone, every reading HomeKit asks for
 * fails at once, so only the first command is logged as it is, and the others at debug level
 * until fhem answers again, which then says how many there were.
 */
function unreached(state: PluginState, log: Logging, baseUrl: string, text: string): void {
  const missed = state.unreachedCommands[baseUrl];
  if (missed === undefined) {
    state.unreachedCommands[baseUrl] = 0;
    log(text + ' (until fhem answers again, further commands that do not reach it are logged at debug level)');
  } else {
    state.unreachedCommands[baseUrl] = missed + 1;
    log.debug(text);
  }
}

/** fhem answered a command: says so if commands did not reach it before */
function reachedAgain(state: PluginState, log: Logging, baseUrl: string): void {
  const missed = state.unreachedCommands[baseUrl];
  if (missed === undefined) {
    return;
  }
  delete state.unreachedCommands[baseUrl];
  log('FHEM answers commands again' + (missed > 0 ? '; ' + missed + ' more command' + (missed === 1 ? '' : 's') + ' did not reach it meanwhile' : ''));
}

/**
 * Asks fhem for the devices of the filter. The callback gets the response and the list of
 * devices, or no list when fhem answered something else.
 *
 * @param level the level the address that is asked is logged at
 */
export function fetchDevices(
  state: PluginState,
  log: Logging,
  connection: FhemConnection,
  filter: string | undefined,
  callback: (error: Error | undefined, response?: HttpResponse, devices?: DeviceList) => void,
  level: 'info' | 'debug' = 'info',
): void {
  const url = devicesUrl(connection.base_url, filter, state.csrfToken[connection.base_url]);
  log[level]('fetching: ' + withoutToken(url));

  getText(url, { ...requestOptions(connection), gzip: true, timeout: DEVICE_LIST_TIMEOUT }, (err, response, body) => {
    if (response) {
      rememberCsrfToken(state, connection.base_url, response);
    }
    callback(err, response, deviceList(body));
  });
}

/** what jsonlist2 answered, if it is a list of devices: no JSON may be an error page, or nothing at all */
export function deviceList(body: string | undefined): DeviceList | undefined {
  try {
    const answer = JSON.parse(body as string) as Partial<DeviceList> | null;
    return Array.isArray(answer?.Results) ? (answer as DeviceList) : undefined;
  } catch {
    return undefined;
  }
}

/** the csrf token FHEMWEB hands out with an answer: empty for a FHEMWEB that has none */
export function csrfTokenOf(response: HttpResponse): string {
  const token = response.headers['x-fhem-csrftoken'];
  return token ? String(token) : '';
}

/**
 * Takes the csrf token from any answer of FHEMWEB that carries one, so that the next request is
 * sent with the token fhem has now. FHEMWEB sends it with every answer, also with the one that
 * refuses a command for a wrong token. An answer without the header leaves the token as it is:
 * whether fhem has none is for the answer to the long poll to say.
 *
 * @returns the token of the answer, if it has one
 */
export function rememberCsrfToken(state: PluginState, baseUrl: string, response: HttpResponse): string | undefined {
  const token = csrfTokenOf(response);
  if (token) {
    state.csrfToken[baseUrl] = token;
    return token;
  }
  return undefined;
}

// the reasons Node gives for a certificate it does not accept
const certificateErrors = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_UNTRUSTED',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/** whether the connection failed because the certificate of the server was not accepted */
export function isCertificateError(error: Error): boolean {
  return certificateErrors.has(String((error as { code?: unknown }).code));
}

/** an error as text, with the reason Node gives for a failed connection, and what to do about a certificate that was not accepted */
export function describeError(error: Error): string {
  const errors = (error as AggregateError).errors as Error[] | undefined;
  const text = String(errors?.length && !error.message ? errors[0] : error);
  if (isCertificateError(error)) {
    return text + ' (the certificate of fhem is not trusted. make node trust it, or set rejectUnauthorized to false for the platform)';
  }
  return text;
}
