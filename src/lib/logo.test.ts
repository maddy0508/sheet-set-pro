import { describe, expect, it } from 'vitest';
import { fitWithin, LOGO_MAX_PX } from './logo';

/**
 * A logo is stored with the workspace and copied into every issued document, so its size has to
 * be bounded without distorting it or refusing an image the operator actually has.
 */

describe('fitting a logo inside the stored size', () => {
  it('leaves a small image at its own size', () => {
    expect(fitWithin(200, 120)).toEqual({ width: 200, height: 120 });
  });

  it('scales the longest side down and keeps the aspect ratio', () => {
    expect(fitWithin(2048, 1372)).toEqual({ width: LOGO_MAX_PX, height: 343 });
    expect(fitWithin(800, 1600)).toEqual({ width: 256, height: LOGO_MAX_PX });
  });

  it('never produces a zero dimension for a real image', () => {
    expect(fitWithin(4000, 1)).toEqual({ width: LOGO_MAX_PX, height: 1 });
  });

  it('reports an image with no size instead of guessing one', () => {
    expect(fitWithin(0, 100)).toEqual({ width: 0, height: 0 });
    expect(fitWithin(Number.NaN, 100)).toEqual({ width: 0, height: 0 });
  });
});
