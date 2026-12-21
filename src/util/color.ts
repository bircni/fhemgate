// colour conversions between what fhem devices report (rgb as hex, CIE xy, colour temperature)
// and the hue, saturation and brightness HomeKit works with. hue, saturation and value are
// fractions between 0 and 1 here.

import { looselyEqual } from './loose.ts';

export type Hsv = [h: number | undefined, s: number, v: number];

/** a colour component as a whole number from 0 to 255. what is no number counts as 0. */
function toByte(component: number): number {
  const rounded = Math.round(component);
  if (isNaN(rounded) || rounded < 0) {
    return 0;
  }
  return rounded > 255 ? 255 : rounded;
}

/**
 * Six hex digits for three components, given one by one or as a list. A component outside of
 * 0 to 255 is taken for the nearest of the two.
 */
export function rgb2hex(r: number | number[], g?: number, b?: number): string {
  const [red, green, blue] = g === undefined ? (r as [number, number, number]) : [r as number, g, b as number];

  return (0x1000000 + toByte(red) * 0x10000 + toByte(green) * 0x100 + toByte(blue)).toString(16).substring(1);
}

export function hsv2rgb(h: number, s: number, v: number): string {
  let r = 0.0;
  let g = 0.0;
  let b = 0.0;

  if (looselyEqual(s, 0)) {
    r = v;
    g = v;
    b = v;
  } else {
    let i = Math.floor(h * 6.0);
    const f = h * 6.0 - i;
    const p = v * (1.0 - s);
    const q = v * (1.0 - s * f);
    const t = v * (1.0 - s * (1.0 - f));
    i = i % 6;

    if (i === 0) {
      r = v;
      g = t;
      b = p;
    } else if (i === 1) {
      r = q;
      g = v;
      b = p;
    } else if (i === 2) {
      r = p;
      g = v;
      b = t;
    } else if (i === 3) {
      r = p;
      g = q;
      b = v;
    } else if (i === 4) {
      r = t;
      g = p;
      b = v;
    } else if (i === 5) {
      r = v;
      g = p;
      b = q;
    }
  }

  return rgb2hex(Math.round(r * 255), Math.round(g * 255), Math.round(b * 255));
}

/**
 * The colour of a colour temperature in mired, or in kelvin for values above 1000.
 * Calculation from http://www.tannerhelland.com/4435/convert-temperature-rgb-algorithm-code
 */
export function ct2rgb(ct: number | string): string {
  // a HUEDevice has the kelvin behind it: `366 (2732K)`
  let mired = parseFloat(String(ct));
  if (!Number.isFinite(mired) || mired <= 0) {
    // no colour temperature (also an empty reading or 0, which would divide by 0): white
    return 'ffffff';
  }

  // kelvin -> mired
  if (mired > 1000) {
    mired = 1000000 / mired;
  }

  // adjusted by 1000K
  const temp = 1000000 / mired / 100 + 10;

  let r = 255;
  if (temp > 66) {
    r = 329.698727446 * Math.pow(temp - 60, -0.1332047592);
  }
  if (r < 0) {
    r = 0;
  }
  if (r > 255) {
    r = 255;
  }

  let g = temp <= 66 ? 99.4708025861 * Math.log(temp) - 161.1195681661 : 288.1221695283 * Math.pow(temp - 60, -0.0755148492);
  if (g < 0) {
    g = 0;
  }
  if (g > 255) {
    g = 255;
  }

  let b = 255;
  if (temp <= 19) {
    b = 0;
  } else if (temp < 66) {
    b = 138.5177312231 * Math.log(temp - 10) - 305.0447927307;
  }
  if (b < 0) {
    b = 0;
  }
  if (b > 255) {
    b = 255;
  }

  return rgb2hex(Math.round(r), Math.round(g), Math.round(b));
}

/** Calculation from http://www.brucelindbloom.com/index.html */
export function xyY2rgb(xValue: number | string, yValue: number | string, YValue: number): string {
  const x = Number(xValue);
  const y = Number(yValue);
  let Y = YValue;

  let r = 0;
  let g = 0;
  let b = 0;

  if (y > 0) {
    let X = (x * Y) / y;
    let Z = ((1 - x - y) * Y) / y;

    if (X > 1 || Y > 1 || Z > 1) {
      const f = Math.max(X, Y, Z);
      X /= f;
      Y /= f;
      Z /= f;
    }

    r = 0.7982 * X + 0.3389 * Y - 0.1371 * Z;
    g = -0.5918 * X + 1.5512 * Y + 0.0406 * Z;
    b = 0.0008 * X + 0.0239 * Y + 0.9753 * Z;

    if (r > 1 || g > 1 || b > 1) {
      const f = Math.max(r, g, b);
      r /= f;
      g /= f;
      b /= f;
    }
  }

  return rgb2hex(Math.round(r * 255), Math.round(g * 255), Math.round(b * 255));
}

/** hue, saturation and value of a colour given as six hex digits, or as three components from 0 to 1 */
export function rgb2hsv(red?: number | string, green?: number, blue?: number): Hsv | undefined {
  if (red === undefined) {
    return undefined;
  }

  let r: number;
  let g: number;
  let b: number;
  if (green === undefined) {
    const str = red as string;
    r = parseInt(str.substring(0, 2), 16) / 255;
    g = parseInt(str.substring(2, 4), 16) / 255;
    b = parseInt(str.substring(4, 6), 16) / 255;
  } else {
    r = red as number;
    g = green;
    b = blue as number;
  }

  const M = Math.max(r, g, b);
  const m = Math.min(r, g, b);
  const c = M - m;

  let h: number | undefined;
  if (c === 0) {
    h = 0;
  } else if (M === r) {
    h = ((360 + 60 * ((g - b) / c)) % 360) / 360;
  } else if (M === g) {
    h = (60 * ((b - r) / c) + 120) / 360;
  } else if (M === b) {
    h = (60 * ((r - g) / c) + 240) / 360;
  }

  const s = M === 0 ? 0 : c / M;
  const v = M;

  return [h, s, v];
}
