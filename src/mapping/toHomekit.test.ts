import { describe, expect, it } from 'vitest';
import { createLog } from '../../test/support/log.ts';
import { reading2homekit } from './toHomekit.ts';
import type { Mapping, PreparedMapping } from './types.ts';

function prepared(mapping: Mapping) {
  const log = createLog();
  return { mapping: { informId: 'd-r', ...mapping, log } as unknown as PreparedMapping, log };
}

describe('reading2homekit', () => {
  it('applies part, values, factor, limits, steps and invert in this order', () => {
    const { mapping } = prepared({
      reading: 'r',
      format: 'float',
      part: 1,
      value2homekit: { low: '10' },
      value2homekit_re: [],
      factor: 2,
      minValue: 0,
      maxValue: 30,
      minStep: 5,
      invert: true,
    });

    // 'low' -> '10' -> 20 -> within 0..30 -> a multiple of 5 -> 30 - 20 + 0
    expect(reading2homekit(mapping, 'x low')).toBe(10);
  });

  it('uses the default for a reading without the part instead of the raw text', () => {
    const { mapping } = prepared({ reading: 'r', format: 'float', part: 1, factor: 2, default: 0 });

    expect(reading2homekit(mapping, 'T: 21.5')).toBe(43);
    expect(reading2homekit(mapping, '21.5')).toBe(0);
    expect(mapping.cached).toBe(0);

    const { mapping: bool } = prepared({ reading: 'r', format: 'bool', part: 1, valueOn: 'open' });
    expect(reading2homekit(bool, 'closed')).toBeUndefined();
  });

  it('scales a fractional reading by max before it rounds it to a whole number', () => {
    const { mapping } = prepared({ reading: 'r', format: 'int', max: 1, maxValue: 100 });

    expect(reading2homekit(mapping, '0.25')).toBe(25);
    expect(reading2homekit(mapping, '0.5')).toBe(50);
    expect(reading2homekit({ ...mapping, max: 10 }, '2.5')).toBe(25);
  });

  it('rounds a negative reading to the nearest whole number', () => {
    const { mapping } = prepared({ reading: 'r', format: 'int', minValue: -90, maxValue: 90 });

    expect(reading2homekit(mapping, '-90')).toBe(-90);
    expect(reading2homekit(mapping, '-45.7')).toBe(-46);
    expect(reading2homekit(mapping, '-2.3')).toBe(-2);
    expect(reading2homekit(mapping, '-0.7')).toBe(-1);
    expect(reading2homekit(mapping, '45.7')).toBe(46);
  });

  it('clips to the limits before it inverts', () => {
    const { mapping } = prepared({ reading: 'r', format: 'float', factor: 2, minValue: 0, maxValue: 30, invert: true });

    // 17 -> 34 -> clipped to 30 -> 30 - 30 + 0
    expect(reading2homekit(mapping, '17')).toBe(0);
  });

  it('rounds to a step finer than 0.1 and steps before it clips to the limits', () => {
    for (const reading of ['r', 'temperature']) {
      const { mapping } = prepared({ reading, format: 'float', minValue: 5, maxValue: 30, minStep: 0.05 });
      expect(reading2homekit(mapping, '21.53')).toBe(21.55);

      // 10 rounds up to 12, the next multiple of 4, which lies past maxValue
      const { mapping: coarse } = prepared({ reading, format: 'float', minValue: 0, maxValue: 10, minStep: 4 });
      expect(reading2homekit(coarse, '10')).toBe(10);
    }
  });

  it('matches the patterns of the values against what the threshold made of the reading', () => {
    const { mapping } = prepared({
      reading: 'r',
      format: 'int',
      threshold: 20,
      value2homekit: {},
      value2homekit_re: [
        { re: '^1$', to: 5 },
        { re: '^0$', to: 6 },
      ],
    });

    expect(reading2homekit(mapping, '30')).toBe(5);
    expect(reading2homekit(mapping, '10')).toBe(6);
  });

  it('has no value for a reading that is not in the values of the mapping', () => {
    const { mapping, log } = prepared({ reading: 'r', format: 'float', value2homekit: { low: '10' }, value2homekit_re: [] });

    expect(reading2homekit(mapping, 'high')).toBeUndefined();
    expect(log.lines).toEqual(['warn d-r value high not handled in values']);
  });

  it('warns about a value that is not in the values of the mapping once, however often it arrives', () => {
    const { mapping, log } = prepared({ reading: 'r', format: 'float', value2homekit: { low: '10' }, value2homekit_re: [] });
    const other = prepared({ reading: 'r', format: 'float', value2homekit: { low: '10' }, value2homekit_re: [] });

    for (const value of ['high', 'low', 'high', 'higher', 'high']) {
      reading2homekit(mapping, value);
    }
    reading2homekit(other.mapping, 'high');

    expect(log.lines.filter((line) => !line.startsWith('info '))).toEqual([
      'warn d-r value high not handled in values',
      'warn d-r value higher not handled in values',
    ]);
    expect(other.log.lines).toEqual(['warn d-r value high not handled in values']);
  });

  it('warns once about a value of a reading that several mappings read', () => {
    const { mapping, log } = prepared({ reading: 'r', format: 'float', value2homekit: { low: '10' }, value2homekit_re: [] });
    const target = { ...mapping, value2homekit: { low: '20' } } as PreparedMapping;

    reading2homekit(mapping, 'high');
    reading2homekit(target, 'high');

    expect(log.lines.filter((line) => !line.startsWith('info '))).toEqual(['warn d-r value high not handled in values']);
  });

  it('remembers the converted value at the mapping', () => {
    const { mapping, log } = prepared({ reading: 'r', format: 'int', characteristic_type: 'Brightness' });

    expect(reading2homekit(mapping, '41.6')).toBe(42);
    expect(mapping.cached).toBe(42);
    expect(log.lines).toEqual([]);
    expect(log.debugLines).toEqual(["    caching: Brightness: 42 (as number; from '41.6')"]);
  });

  it('answers the reading as it is for a mapping without format', () => {
    expect(reading2homekit(prepared({ reading: 'r' }).mapping, 'text')).toBe('text');
  });

  it('ignores readings that only say what was set', () => {
    const { mapping } = prepared({ reading: 'r', format: 'bool', default: 7 });

    expect(reading2homekit(mapping, 'set-on')).toBe(7);
    expect(reading2homekit(prepared({ reading: 'r', format: 'bool' }).mapping, 'set_on')).toBeUndefined();
  });

  it('falls back to the default when the function of the mapping answers nothing', () => {
    const { mapping, log } = prepared({ reading2homekit: () => undefined, default: 3, name: 'Custom' });

    expect(reading2homekit(mapping, 'x')).toBe(3);
    expect(log.debugLines).toEqual(["    caching: Custom: 3 (as number; from 'mapping.default')"]);
  });

  it('uses the default for a temperature, humidity or onoff reading that is not a number', () => {
    for (const reading of ['temperature', 'measured-temp', 'humidity', 'onoff']) {
      const { mapping, log } = prepared({ reading, minValue: -50, maxValue: 100, minStep: 0.5, default: 0 });

      expect(reading2homekit(mapping, 'n/a')).toBe(0);
      expect(mapping.cached).toBe(0);
      expect(log.errors()).toEqual(['error d-r not a number: n/a']);

      const { mapping: bare } = prepared({ reading });
      expect(reading2homekit(bare, 'n/a')).toBeUndefined();
      expect(bare.cached).toBeUndefined();
    }
  });

  it('converts a value that is not text like the text for it', () => {
    expect(reading2homekit(prepared({ reading: 'r', format: 'int' }).mapping, 5)).toBe(5);
    expect(reading2homekit(prepared({ reading: 'r', format: 'bool' }).mapping, 1)).toBe(true);
    expect(reading2homekit(prepared({ reading: 'r', format: 'bool' }).mapping, false)).toBe(false);
    expect(reading2homekit(prepared({ reading: 'state', On: true }).mapping, 0)).toBe(1);
    expect(reading2homekit(prepared({ reading: 'r', format: 'int', value2homekit: { 1: 3 }, value2homekit_re: [] }).mapping, 1)).toBe(3);
  });

  it('reads a fraction other than 0 as on for a bool mapping without valueOn and valueOff', () => {
    const { mapping } = prepared({ reading: 'power', format: 'bool' });

    expect(reading2homekit(mapping, '0.4')).toBe(true);
    expect(reading2homekit(mapping, '-0.5')).toBe(true);
    expect(reading2homekit(mapping, '12.5')).toBe(true);
    expect(reading2homekit(mapping, '0')).toBe(false);
    expect(reading2homekit(mapping, '0.0')).toBe(false);
  });

  it('has no value for a reading that is null', () => {
    expect(reading2homekit(prepared({ reading: 'r', format: 'int' }).mapping, null)).toBeUndefined();
  });

  it('fails for a mapping that can not log', () => {
    expect(() => reading2homekit({ reading: 'r' } as PreparedMapping, 'x')).toThrow(TypeError);
  });
});
