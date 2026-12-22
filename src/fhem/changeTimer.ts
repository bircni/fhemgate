// when the devices of a fhem are listed again after something changed in it

/** milliseconds without another change before the devices are listed: who sets up a device changes several things in a row */
export const CHANGES_QUIET = 5 * 1000;

/** milliseconds after the first change at which the devices are listed also when more changes keep coming */
export const CHANGES_PATIENCE = 30 * 1000;

/** milliseconds after a listing in which the devices are not listed for another change */
export const LISTING_PAUSE = 60 * 1000;

/**
 * The pause is at least this many times as long as the listing took. fhem does one thing at a
 * time, and nothing else while it lists its devices, which takes seconds in a large one.
 */
export const LISTING_PAUSE_FACTOR = 50;

/** Has the devices listed once a fhem in which something changed has been quiet for a moment, and not too often. */
export class ChangeTimer {
  readonly #list: () => void;
  /** set from the first change that is not listed yet */
  #changed = false;
  #quiet?: ReturnType<typeof setTimeout>;
  #patience?: ReturnType<typeof setTimeout>;
  #pause?: ReturnType<typeof setTimeout>;

  constructor(list: () => void) {
    this.#list = list;
  }

  /** something changed that the devices are to be listed for */
  changed(): void {
    this.#changed = true;
    if (this.#pause !== undefined) {
      return;
    }
    const due = (): void => {
      this.cancel();
      this.#list();
    };
    clearTimeout(this.#quiet);
    // homebridge is not kept from ending by any of the waits
    this.#quiet = setTimeout(due, CHANGES_QUIET).unref();
    this.#patience ??= setTimeout(due, CHANGES_PATIENCE).unref();
  }

  /** the devices were listed for a change, which took that many milliseconds. changes since they were asked for wait until the pause is over. */
  listed(took: number): void {
    this.#stopWaiting();
    clearTimeout(this.#pause);
    this.#pause = setTimeout(
      () => {
        this.#pause = undefined;
        if (this.#changed) {
          this.changed();
        }
      },
      Math.max(LISTING_PAUSE, took * LISTING_PAUSE_FACTOR),
    ).unref();
  }

  /** the devices are being listed, or will be anyway: the changes so far need no listing of their own */
  cancel(): void {
    this.#changed = false;
    this.#stopWaiting();
  }

  #stopWaiting(): void {
    clearTimeout(this.#quiet);
    clearTimeout(this.#patience);
    this.#quiet = undefined;
    this.#patience = undefined;
  }
}
