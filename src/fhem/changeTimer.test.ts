import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHANGES_PATIENCE, CHANGES_QUIET, ChangeTimer, LISTING_PAUSE, LISTING_PAUSE_FACTOR } from './changeTimer.ts';

describe('the wait before the devices are listed again', () => {
  const list = vi.fn();
  let timer: ChangeTimer;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    list.mockClear();
    timer = new ChangeTimer(list);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('ends once fhem was quiet for a moment, with one listing for all changes', () => {
    for (let change = 0; change < 3; change++) {
      timer.changed();
      vi.advanceTimersByTime(CHANGES_QUIET - 1);
    }
    expect(list).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(list).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(CHANGES_PATIENCE * 2);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('is not put off for ever by changes that keep coming', () => {
    for (let passed = 0; passed < CHANGES_PATIENCE; passed += 1000) {
      expect(list).not.toHaveBeenCalled();
      timer.changed();
      vi.advanceTimersByTime(1000);
    }

    expect(list).toHaveBeenCalledTimes(1);
  });

  it('lasts until the pause after a listing is over', () => {
    timer.listed(10);
    timer.changed();
    vi.advanceTimersByTime(LISTING_PAUSE - 1);
    timer.changed();
    vi.advanceTimersByTime(CHANGES_QUIET);
    expect(list).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('lasts until the pause is over for a change that came while the devices were listed', () => {
    timer.changed();
    timer.listed(10);
    vi.advanceTimersByTime(LISTING_PAUSE);
    expect(list).not.toHaveBeenCalled();

    vi.advanceTimersByTime(CHANGES_QUIET);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('does not list the devices after the pause when nothing changed', () => {
    timer.listed(10);
    vi.advanceTimersByTime(LISTING_PAUSE * 10);

    expect(list).not.toHaveBeenCalled();
  });

  it('is longer after a listing that took long', () => {
    const took = 4000;
    timer.listed(took);
    timer.changed();
    vi.advanceTimersByTime(took * LISTING_PAUSE_FACTOR - 1);
    expect(list).not.toHaveBeenCalled();

    vi.advanceTimersByTime(CHANGES_QUIET + 1);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('is given up when the devices are listed anyway', () => {
    timer.changed();
    timer.cancel();
    vi.advanceTimersByTime(CHANGES_PATIENCE * 2);
    expect(list).not.toHaveBeenCalled();

    timer.changed();
    vi.advanceTimersByTime(CHANGES_QUIET);
    expect(list).toHaveBeenCalledTimes(1);
  });
});
