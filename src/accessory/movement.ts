// a blind, window or door that moves: what HomeKit is told it is on the way to
import type { Characteristic } from '@homebridge/hap-nodejs';
import type { HAP } from 'homebridge';
import type { HomekitValue, Mapping, Mappings } from '../mapping/types.ts';

/** milliseconds a blind that reports its movement and stands still has to set off after HomeKit moved it */
export const SETS_OFF_WITHIN = 20 * 1000;

/** milliseconds in which a blind that was moved again may stop first, to turn round */
export const TURNS_WITHIN = 5 * 1000;

/** milliseconds after which a blind has arrived whatever it reports, as the end of its movement may have been missed */
export const ARRIVES_WITHIN = 3 * 60 * 1000;

/** how far from the position it was moved to a blind may stop */
const TOLERANCE = 2;

/** a mapping whose characteristic was built */
type Shown = Mapping & { characteristic: Characteristic };

const listOf = (entry: Mapping | Mapping[] | undefined): Mapping[] => (Array.isArray(entry) ? entry : entry ? [entry] : []);
const isShown = (mapping: Mapping | undefined): mapping is Shown => typeof mapping?.characteristic === 'object';

/**
 * Keeps the target of every blind apart from its position while it moves.
 *
 * The Home app calls a blind opening or closing while its target differs from its position. Most
 * modules have one reading for both, so that the target would follow the position, and the blind
 * seem to stand still all the way. A target with such a reading is therefore the position HomeKit
 * asked for until the blind stops, or the end it moves towards when something else moved it.
 *
 * Called once the characteristics of the accessory are built.
 */
export function showMovement(mappings: Mappings, hap: HAP): void {
  const positions = listOf(mappings.CurrentPosition);
  const movements = listOf(mappings.PositionState);

  for (const target of listOf(mappings.TargetPosition)) {
    const position = positions.find((each) => each.subtype === target.subtype);
    if (isShown(target) && position !== undefined && target.informId !== undefined && target.informId === position.informId) {
      follow(
        target,
        position,
        movements.filter(isShown).find((each) => each.subtype === target.subtype && each.reading !== undefined),
        hap,
      );
    }
  }
}

/** @param movement which way the blind moves, if it reports that */
function follow(target: Shown, position: Mapping, movement: Shown | undefined, hap: HAP): void {
  const { DECREASING, INCREASING } = hap.Characteristic.PositionState;

  /** the position HomeKit moved the blind to, when, and how far it still has to go: below 0 to open further */
  let asked: { position: number; at: number; left: number } | undefined;
  /** the end the blind moves towards, while it reports that it moves */
  let end: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const arrived = (): void => {
    clearTimeout(timer);
    asked = undefined;
    end = undefined;
    show(position.cached);
  };
  const arrivesWithin = (milliseconds: number): void => {
    clearTimeout(timer);
    timer = setTimeout(arrived, milliseconds);
    timer.unref();
  };
  const show = (value: HomekitValue | undefined): void => {
    if (value !== undefined) {
      target.cached = value;
      target.characteristic.updateValue(value);
    }
  };

  target.whileMoving = (reported) => {
    // without a report of its movement the positions tell when the blind is there, and when
    // something else moves it: past its target, or away from it once it had the time to turn round
    if (asked !== undefined && movement === undefined) {
      const left = Number(reported) - asked.position;
      const there = Math.abs(left) <= TOLERANCE;
      const past = left * asked.left < 0;
      const away = Math.abs(left) > Math.abs(asked.left) && Date.now() - asked.at >= TURNS_WITHIN;
      asked.left = left;
      if (there || past || away) {
        clearTimeout(timer);
        asked = undefined;
      }
    }
    return asked?.position ?? end ?? reported;
  };

  target.characteristic.on('change', ({ reason, newValue }) => {
    if (reason === hap.ChangeReason.WRITE) {
      asked = { position: Number(newValue), at: Date.now(), left: Number(position.cached ?? newValue) - Number(newValue) };
      target.cached = asked.position;
      const underWay = movement === undefined || end !== undefined;
      arrivesWithin(underWay ? ARRIVES_WITHIN : SETS_OFF_WITHIN);
    }
  });

  movement?.characteristic.on('change', ({ newValue }) => {
    const towards = newValue === INCREASING ? 100 : newValue === DECREASING ? 0 : undefined;
    if (towards === end) {
      return;
    }
    end = towards;
    if (end !== undefined) {
      arrivesWithin(ARRIVES_WITHIN);
      show(asked?.position ?? end);
      return;
    }

    const turning = asked === undefined ? 0 : asked.at + TURNS_WITHIN - Date.now();
    if (turning > 0) {
      arrivesWithin(turning);
    } else {
      arrived();
    }
  });
}
