// what is said between the plugin and FHEMWEB, the web server of fhem: the urls the plugin
// asks for and the lines of the event stream. nothing in here talks to the network.

/** the long poll: every event of fhem as one JSON line, from the given time on */
export function longpollUrl(baseUrl: string, lastEventTime: number | undefined, now: number): string {
  const filter = '.*';
  const since = lastEventTime ? lastEventTime / 1000 : 'null';
  const query = '?XHR=1&inform=type=status;addglobal=1;filter=' + filter + ';since=' + since + ';fmt=JSON&timestamp=' + now;

  return encodeURI(baseUrl + query);
}

/**
 * The url that runs a fhem command. The command is encoded completely, so that a `;`, `&` or
 * `#` in a value stays part of the command.
 *
 * A `+` is the exception and is sent as it is. FHEMWEB reads it as a blank, and mappings rely on
 * that: the activities of a harmony hub, and commands in a homebridgeMapping written as JSON.
 */
export function commandUrl(baseUrl: string, cmd: string, csrfToken: string | undefined): string {
  let query = encodeURIComponent(cmd).replaceAll('%2B', '+');
  if (csrfToken) {
    query += '&fwcsrf=' + encodeURIComponent(csrfToken);
  }
  query += '&XHR=1';
  return baseUrl + '?cmd=' + query;
}

/** the url as it may be logged: the csrf token lets whoever has it run commands in fhem, so it is left out */
export function withoutToken(url: string): string {
  return url.replace(/([?&]fwcsrf=)[^&#]*/, '$1***');
}

/** the url that lists the devices of a devspec with everything fhem knows about them. all devices without a filter. */
export function devicesUrl(baseUrl: string, filter: string | undefined, csrfToken: string | undefined): string {
  let cmd = 'jsonlist2';
  if (filter) {
    cmd += '%20' + encodeURIComponent(filter);
  }
  if (csrfToken) {
    cmd += '&fwcsrf=' + encodeURIComponent(csrfToken);
  }
  return baseUrl + '?cmd=' + cmd + '&XHR=1';
}

/** a reading that changed */
export interface FhemEvent {
  /** `<device>-<reading>` as fhem sent it */
  informId: string;
  /**
   * The part of the id before the first dash, and the rest. For a device with a dash in its
   * name the device is cut short. Only the colour handling of the long poll uses these.
   */
  device: string;
  reading: string;
  value: string;
}

/**
 * Reads one line of the event stream: a JSON list of id, value and html, or the three separated
 * by `<<`. Answers undefined for lines that are no change of a reading: timestamps, events for
 * the web frontend, and the echo of a set command.
 *
 * A line that starts like JSON and is none is reported to the log, if one is given, and skipped.
 * Fails for a JSON line whose id or value is not text.
 */
export function parseEventLine(line: string, log?: { warn(message: string): void }): FhemEvent | undefined {
  let d: string[];
  if (line.startsWith('[')) {
    try {
      d = JSON.parse(line) as string[];
    } catch (err) {
      log?.warn('longpoll JSON.parse: ' + String(err));
      return undefined;
    }
  } else {
    d = line.split('<<', 3);
  }

  if (d.length !== 3) {
    return undefined;
  }
  const [informId, value] = d as [string, string, string];
  if (informId.match(/-ts$/)) {
    return undefined;
  }
  if (informId.match(/^#FHEMWEB:/)) {
    return undefined;
  }

  const match = informId.match(/([^-]*)-(.*)/);
  if (!match) {
    return undefined;
  }

  if (value.match(/^set-/)) {
    return undefined;
  }

  return { informId: informId, device: match[1] as string, reading: match[2] as string, value: value };
}

/** what fhem tells of a device whose definition changed: that it is new, gone, or set up in another way */
export type DefinitionChange =
  | { kind: 'defined' | 'deleted' | 'modified'; device: string }
  | { kind: 'renamed'; device: string; to: string }
  /** an attribute was set to the value, or deleted if there is none */
  | { kind: 'attribute'; device: string; attribute: string; value?: string };

/**
 * Reads an event of the stream as a change of the definition of a device. FHEMWEB passes on what
 * the device `global` tells of the others in two forms: `global-DEFINED` with the name of the
 * device, and in the same way DELETED, RENAMED and DELETEATTR, but `<device>-MODIFIED` with the
 * name again, and `<device>-a-<attribute>` with the value of an attribute that was set.
 *
 * Devices fhem defines for a moment only are not told of. Neither is a `rereadcfg`, which ends the
 * long poll. The attributes of `global` itself are none of a device.
 */
export function definitionChange({ informId, value }: FhemEvent): DefinitionChange | undefined {
  const told = /^global-(DEFINED|DELETED|RENAMED|DELETEATTR)$/.exec(informId);
  if (told) {
    const [device, second] = value.split(' ');
    if (!device) {
      return undefined;
    }
    if (told[1] === 'RENAMED') {
      return second ? { kind: 'renamed', device, to: second } : undefined;
    }
    if (told[1] === 'DELETEATTR') {
      return second ? { kind: 'attribute', device, attribute: second } : { kind: 'modified', device };
    }
    return { kind: told[1] === 'DEFINED' ? 'defined' : 'deleted', device };
  }

  const [, device, attribute] = /^([^-]+)-(?:MODIFIED|a-(.+))$/.exec(informId) ?? [];
  if (device === undefined || device === 'global') {
    return undefined;
  }
  if (attribute !== undefined) {
    return { kind: 'attribute', device, attribute, value };
  }
  return value === device ? { kind: 'modified', device } : undefined;
}

/** milliseconds to wait before the long poll is opened again after it ended for the nth time in a row */
export function reconnectDelayAfterEnd(disconnects: number): number {
  const timeout = 500 * disconnects - 300;
  return timeout > 30000 ? 30000 : timeout;
}

/** milliseconds to wait before the long poll is tried again after it failed for the nth time in a row */
export function retryDelayAfterError(disconnects: number): number {
  const timeout = 3000 * disconnects;
  return timeout > 30000 ? 30000 : timeout;
}
