import { describe, expect, it } from 'vitest';
import { createLog } from '../../test/support/log.ts';
import { commandFor, type CommandSource } from './toFhem.ts';
import type { Mapping, PreparedMapping } from './types.ts';

function source(): CommandSource {
  return { name: 'acc', type: 'dummy', device: 'dev', mappings: {}, log: createLog() as unknown as CommandSource['log'] };
}

const prepared = (mapping: Mapping) => ({ device: 'dev', characteristic_type: 'X', ...mapping, log: createLog() }) as unknown as PreparedMapping;

describe('commandFor', () => {
  it('appends the value to the command of the mapping', () => {
    expect(commandFor(source(), prepared({ cmd: 'pct' }), 40)).toBe('set dev pct 40');
  });

  it('inverts, divides by the factor and scales to the range of the device, in this order', () => {
    const mapping = prepared({ cmd: 'bri', invert: true, minValue: 0, maxValue: 100, factor: 0.5, max: 254 });

    // 100 - 25 = 75, 75 / 0.5 = 150, 150 * 254 / 100
    expect(commandFor(source(), mapping, 25)).toBe('set dev bri 381');
  });

  it('keeps the fraction when max is smaller than the range in homekit', () => {
    const mapping = prepared({ cmd: 'level', maxValue: 100, max: 1 });

    expect(commandFor(source(), mapping, 30)).toBe('set dev level 0.3');
    expect(commandFor(source(), mapping, 70)).toBe('set dev level 0.7');
    expect(commandFor(source(), mapping, 100)).toBe('set dev level 1');
  });

  it('divides by the factor without the noise of binary fractions', () => {
    const mapping = prepared({ cmd: 'x', factor: 0.1 });

    expect(commandFor(source(), mapping, 0.3)).toBe('set dev x 3');
    expect(commandFor(source(), mapping, 21.7)).toBe('set dev x 217');
  });

  it('inverts on and off, as the reading is inverted', () => {
    const mapping = prepared({ characteristic_type: 'On', cmdOn: 'on', cmdOff: 'off', invert: true });

    expect(commandFor(source(), mapping, true)).toBe('set dev off');
    expect(commandFor(source(), mapping, false)).toBe('set dev on');
    expect(commandFor(source(), prepared({ cmd: 'power', invert: true }), true)).toBe('set dev power false');
  });

  it('prefers cmdOn and cmdOff, then the cmds table, then its patterns', () => {
    const mapping = prepared({ cmd: 'x', cmdOn: 'an', cmdOff: 'aus', homekit2cmd: { 2: 'zwei' }, homekit2cmd_re: [{ re: '^3', to: 'drei' }] });

    expect(commandFor(source(), mapping, true)).toBe('set dev an');
    expect(commandFor(source(), mapping, 0)).toBe('set dev aus');
    expect(commandFor(source(), mapping, 2)).toBe('set dev zwei');
    expect(commandFor(source(), mapping, 35)).toBe('set dev drei');
    expect(commandFor(source(), mapping, 4)).toBe('set dev x 4');
  });

  it('sends nothing for a value no command is known for, without a cmd', () => {
    const blind = prepared({ homekit2cmd: { 0: 'down', 50: 'go-my', 100: 'up' } });

    expect(commandFor(source(), blind, 50)).toBe('set dev go-my');
    expect(commandFor(source(), blind, 37)).toBeUndefined();
    expect(commandFor(source(), prepared({ cmdOn: 'press' }), false)).toBeUndefined();
    expect(commandFor(source(), prepared({ cmd: '', cmdOff: 'off' }), 1)).toBeUndefined();
    expect(commandFor(source(), prepared({ homekit2cmd: { 0: 'open' } }), 1)).toBeUndefined();
  });

  it('sends to the device of the mapping and appends its suffix', () => {
    expect(commandFor(source(), prepared({ device: 'other', cmd: 'x', cmdSuffix: '5', commandSuffix: '6' }), 1)).toBe('set other x 1 5');
    expect(commandFor(source(), prepared({ cmd: 'x', commandSuffix: '6' }), 1)).toBe('set dev x 1 6');
  });

  it('sends nothing for a readOnly mapping', () => {
    const from = source();

    expect(commandFor(from, prepared({ cmd: 'x', readOnly: '1' }), 1)).toBeUndefined();
    expect((from.log as unknown as ReturnType<typeof createLog>).lines).toEqual(['info acc NOT sending command x with value 1 for readOnly characteristic']);
  });
});
