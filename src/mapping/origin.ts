// where a mapping comes from: the detection, or the homebridgeMapping attribute of the user
import type { Mapping } from './types.ts';

const detected = new WeakSet<Mapping>();

/** the detection found the mapping */
export function markDetected(mapping: Mapping): void {
  detected.add(mapping);
}

/** the homebridgeMapping attribute names the mapping: it is the user's now */
export function markGiven(mapping: Mapping): void {
  detected.delete(mapping);
}

/**
 * whether the detection found the mapping and the attribute did not name it. only such a
 * mapping is moved to another service, or left out, where its own has no such characteristic.
 */
export function isDetected(mapping: Mapping): boolean {
  return detected.has(mapping);
}
