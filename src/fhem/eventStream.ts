// the long poll: one request to fhem that stays open and carries every event as a line
import type { PluginState } from '../state/pluginState.ts';
import { ct2rgb, rgb2hsv, xyY2rgb, type Hsv } from '../util/color.ts';
import { COMMAND_TIMEOUT, csrfTokenOf, describeError, rememberCsrfToken, requestOptions, type ConnectionStatus, type FhemConnection } from './client.ts';
import { get, getText, type GetRequest, type HttpResponse } from './http.ts';
import { commandUrl, definitionChange, longpollUrl, parseEventLine, reconnectDelayAfterEnd, retryDelayAfterError, type DefinitionChange } from './protocol.ts';

/**
 * Milliseconds without a single byte from fhem after which the long poll is looked at. fhem
 * sends every event of every device down the long poll, so on most installations something
 * arrives every few seconds. A connection that died without either side being told, as after a
 * router restart or behind a proxy, looks exactly like a quiet fhem: nothing arrives.
 */
export const LONGPOLL_IDLE_TIMEOUT = 15 * 60 * 1000;

/**
 * A fhem that really is quiet answers the check, and its long poll is opened again without need.
 * That is harmless but pointless, so the wait doubles each time nothing arrived in between, up
 * to this many milliseconds, and starts over with the first byte that arrives.
 */
export const LONGPOLL_IDLE_TIMEOUT_MAX = 4 * 60 * 60 * 1000;

/** milliseconds fhem has to answer the check of a silent long poll */
export const LONGPOLL_PROBE_TIMEOUT = 10 * 1000;

/**
 * Milliseconds FHEMWEB has to answer the request of the long poll. FHEMWEB answers it at once
 * and sends the events after that, so the wait is the one a command has. A peer that takes the
 * connection and never answers, as a fhem or a proxy that hangs, would otherwise keep the long
 * poll open for ever, with no event and no attempt to open it again.
 */
export const LONGPOLL_ANSWER_TIMEOUT = COMMAND_TIMEOUT;

/**
 * Milliseconds of silence after which the operating system starts to probe the connection of the
 * long poll. It ends the connection with an error when the other side does not answer the probes.
 */
const LONGPOLL_KEEPALIVE = 60 * 1000;

/** how long nothing may arrive before the long poll is checked, after it was opened again that many times in a row for being silent */
export function idleTimeout(reopened: number): number {
  return Math.min(LONGPOLL_IDLE_TIMEOUT * 2 ** reopened, LONGPOLL_IDLE_TIMEOUT_MAX);
}

/** the status of the long poll of a fhem, with what it starts as */
function connectionStatus(state: PluginState, url: string): ConnectionStatus {
  return (state.longpoll[url] ??= { connects: 0, disconnects: 0, received_total: 0, reachable: false });
}

/** who is told of what happens to a long poll */
export interface LongpollListener {
  /**
   * FHEMWEB has answered the request of the long poll, also when it was opened for another
   * connection to the same fhem.
   *
   * @param reopened the long poll was open until now and was opened again by reopenLongpoll:
   *   fhem was there all the time
   */
  connected(reopened: boolean): void;
  /** the definition of a device changed in fhem */
  changed(change: DefinitionChange): void;
}

// who is told, by the status of the long poll. two connections to one fhem share it.
const listeners = new WeakMap<ConnectionStatus, Set<LongpollListener>>();

// the long polls that reopenLongpoll opened again and FHEMWEB has not answered yet
const reopening = new WeakSet<ConnectionStatus>();

// the states whose long polls were stopped because homebridge shuts down: none is opened again
const stopped = new WeakSet<PluginState>();

// how the long poll of each fhem is stopped, by its status: the open request is ended, or the wait before it is opened again
const stops = new WeakMap<ConnectionStatus, () => void>();

/**
 * Homebridge shuts down: every long poll of the state is ended, and none that failed or ended is
 * opened again. Nothing of the plugin keeps homebridge from ending then.
 */
export function stopLongpolls(state: PluginState): void {
  stopped.add(state);
  for (const status of Object.values(state.longpoll)) {
    if (status) {
      stops.get(status)?.();
      stops.delete(status);
      status.reachable = false;
    }
  }
}

/**
 * Opens the long poll again although it is fine. Before December 2026 FHEMWEB decided when it was
 * asked which devices it sends the events of. Of a device that is defined later, or gets another
 * name, it tells just that, and neither its readings nor the attributes it is given.
 *
 * The fhem stays reachable meanwhile. What it tells between the two is lost, so the listeners are
 * told once the new one is answered. Does nothing while the long poll is not open.
 */
export function reopenLongpoll(state: PluginState, connection: FhemConnection, listener: LongpollListener): void {
  const status = connectionStatus(state, connection.base_url);
  if (stopped.has(state) || !status.connected || !status.reachable || reopening.has(status)) {
    return;
  }
  connection.log.debug('longpoll: opening it again to hear of the devices that are new');
  stops.get(status)?.();
  reopening.add(status);
  startLongpoll(state, connection, listener);
}

/**
 * Opens the long poll to the fhem of the connection, unless there is one already, and keeps it
 * open: when it ends or fails it is opened again after a pause that grows with every attempt,
 * for as long as homebridge runs.
 *
 * A long poll nothing arrives on is checked: see watchSilence below.
 *
 * @param listener told every time FHEMWEB has answered the request, and of the devices that change
 */
export function startLongpoll(state: PluginState, connection: FhemConnection, listener: LongpollListener): void {
  if (stopped.has(state)) {
    return;
  }
  const status = connectionStatus(state, connection.base_url);
  let told = listeners.get(status);
  if (told === undefined) {
    told = new Set();
    listeners.set(status, told);
  }
  told.add(listener);

  if (status.connected) {
    return;
  }
  status.connects++;
  status.received = 0;
  status.connected = true;

  const url = longpollUrl(connection.base_url, status.last_event_time, Date.now());
  connection.log.debug('starting longpoll: ' + url);

  let offset = 0;
  let input = '';
  const decoder = new TextDecoder();

  /** takes one line of the stream to the characteristics that are subscribed to its reading */
  const handleLine = (line: string, lastEventTime: number): void => {
    const event = parseEventLine(line, connection.log);
    if (!event) {
      return;
    }

    const subscriptions = state.subscriptions.byInformId[event.informId];
    if (!subscriptions) {
      const change = definitionChange(event);
      if (change) {
        for (const each of told) {
          each.changed(change);
        }
      }
      return;
    }

    state.update(event.informId, event.value);
    status.last_event_time = lastEventTime;

    subscriptions.forEach((subscription) => {
      // a light that takes its colour as xy or colour temperature reports no hue and
      // saturation for it. they are worked out here for the mappings that read them.
      if (subscription.accessory.mappings.colormode) {
        let hsv: Hsv;
        if (event.reading === 'xy') {
          const xy = event.value.split(',');
          hsv = rgb2hsv(xyY2rgb(xy[0] as string, xy[1] as string, 1)) as Hsv;
        } else if (event.reading === 'ct') {
          hsv = rgb2hsv(ct2rgb(event.value)) as Hsv;
        } else {
          return;
        }

        state.update(event.device + '-h', hsv[0]);
        state.update(event.device + '-s', hsv[1]);
        state.update(event.device + '-v', hsv[2]);

        state.update(event.device + '-' + event.reading, event.value, false);
      }
    });
  };

  // set when the long poll is answered with anything but 200: user and password missing or wrong,
  // a wrong webname, a redirect or the error page of a proxy. what comes with it is no event.
  let refused: HttpResponse | undefined;

  let silence: ReturnType<typeof setTimeout> | undefined;

  /** opens the long poll again after the pause, unless homebridge shuts down before */
  const again = (timeout: number): void => {
    const timer = setTimeout(() => {
      startLongpoll(state, connection, listener);
    }, timeout);
    stops.set(status, () => {
      clearTimeout(timer);
    });
  };

  /** the long poll failed: it is tried again after a pause */
  const failed = (err: Error): void => {
    clearTimeout(unanswered);
    clearTimeout(silence);
    status.connected = false;
    status.reachable = false;
    reopening.delete(status);

    status.disconnects++;
    const timeout = retryDelayAfterError(status.disconnects);

    connection.log.error('longpoll error: ' + describeError(err) + ', retry in: ' + timeout + 'msec');
    again(timeout);
  };

  /**
   * Starts the wait for the next byte over. When nothing arrives for too long, the connection
   * may be dead without anybody having been told. fhem is then asked something that costs it
   * nothing. If it answers, it is there and the silent long poll is replaced by a new one, which
   * asks for the events since the last one that arrived. If it does not answer, the long poll is
   * taken for failed and tried again like after any other failure.
   */
  const watchSilence = (): void => {
    clearTimeout(silence);
    const milliseconds = idleTimeout(status.reopened_silent ?? 0);
    silence = setTimeout(() => {
      const minutes = Math.round(milliseconds / 60000);
      connection.log.debug('longpoll: nothing arrived for ' + minutes + ' minutes, asking fhem if it is there');

      // what arrived until fhem is asked. when more arrives before it answers, the long poll is alive.
      const receivedBefore = status.received_total;
      const probe = commandUrl(connection.base_url, '{1}', state.csrfToken[connection.base_url]);
      getText(probe, { ...requestOptions(connection), timeout: LONGPOLL_PROBE_TIMEOUT }, (err, response) => {
        if (response) {
          rememberCsrfToken(state, connection.base_url, response);
        }
        if (!status.connected || request !== current.get(status)) {
          // the long poll ended or was replaced while fhem was asked
          return;
        }
        if (status.received_total !== receivedBefore) {
          connection.log.debug('longpoll: something arrived while fhem was asked, the long poll stays open');
          return;
        }

        request.abort();
        if (err) {
          failed(new Error('nothing arrived for ' + minutes + ' minutes and fhem does not answer (' + describeError(err) + ')'));
          return;
        }
        if (response?.statusCode !== 200) {
          failed(new Error('nothing arrived for ' + minutes + ' minutes and fhem answers ' + response?.statusCode + ' ' + response?.statusMessage));
          return;
        }

        connection.log.info('longpoll: nothing arrived for ' + minutes + ' minutes while fhem answers. opening the long poll again.');
        status.reopened_silent = (status.reopened_silent ?? 0) + 1;
        status.connected = false;
        startLongpoll(state, connection, listener);
      });
    }, milliseconds);
    // homebridge is not kept from ending by this wait
    silence.unref();
  };

  const request = get(
    url,
    { ...requestOptions(connection), keepAlive: LONGPOLL_KEEPALIVE },
    {
      onData: (data) => {
        if (refused) {
          // the text of the refusal, no events
          return;
        }

        status.reopened_silent = 0;
        watchSilence();

        const length = data.length;
        status.received = (status.received ?? 0) + length;
        status.received_total += length;

        input += decoder.decode(data, { stream: true });

        const lastEventTime = Date.now();
        for (;;) {
          const nOff = input.indexOf('\n', offset);
          if (nOff < 0) {
            break;
          }
          const l = input.substring(offset, nOff);
          offset = nOff + 1;

          if (!l.length) {
            continue;
          }

          // a line that can not be handled is reported and the lines after it are still looked at
          try {
            handleLine(l, lastEventTime);
          } catch (err) {
            connection.log.error('  error in longpoll connection: ' + String(err));
          }
        }

        input = input.substring(offset);
        offset = 0;

        // FHEMWEB answers the long poll as it should. with or without a csrf token, fhem was reached then.
        status.disconnects = 0;
      },

      onResponse: (response) => {
        clearTimeout(unanswered);
        if (response.statusCode !== 200) {
          refused = response;
          return;
        }

        state.csrfToken[connection.base_url] = csrfTokenOf(response);
        status.reachable = true;

        watchSilence();
        const reopened = reopening.delete(status);
        for (const each of told) {
          each.connected(reopened);
        }
      },

      onEnd: () => {
        clearTimeout(silence);
        status.connected = false;
        status.reachable = false;
        reopening.delete(status);

        status.disconnects++;

        if (refused) {
          // trying again at once does not help. the pause grows as after a failure, and it is
          // tried for as long as homebridge runs: the password or the address may be corrected in fhem.
          const timeout = retryDelayAfterError(status.disconnects);
          const reason =
            refused.statusCode === 401 || refused.statusCode === 403
              ? 'authentication failed. check user and password (auth) of the platform.'
              : 'this is no long poll of FHEMWEB. check server, port, webname and ssl of the platform.';
          connection.log.error(
            'longpoll refused by fhem with ' + refused.statusCode + ' ' + refused.statusMessage + ': ' + reason + ' retry in: ' + timeout + 'msec',
          );
          again(timeout);
          return;
        }

        const timeout = reconnectDelayAfterEnd(status.disconnects);

        connection.log.error('longpoll ended, reconnect in: ' + timeout + 'msec');
        again(timeout);
      },

      onError: failed,
    },
  );
  current.set(status, request);

  const unanswered = setTimeout(() => {
    request.abort();
    failed(new Error('no answer within ' + LONGPOLL_ANSWER_TIMEOUT / 1000 + ' seconds'));
  }, LONGPOLL_ANSWER_TIMEOUT);
  // homebridge is not kept from ending by this wait
  unanswered.unref();

  stops.set(status, () => {
    clearTimeout(unanswered);
    clearTimeout(silence);
    request.abort();
    status.connected = false;
  });
}

// the request of the long poll that is open for each fhem, by the status of its connection
const current = new WeakMap<ConnectionStatus, GetRequest>();
