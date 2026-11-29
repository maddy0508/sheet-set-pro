import { describe, expect, it } from 'vitest';
import { repriceLineStructure } from './pricing';

type Line = {
  key: string;
  description: string;
  qtyMicro: number;
  unit: string;
  unitPriceCents: number;
};

const line = (overrides: Partial<Line> & Pick<Line, 'key'>): Line => ({
  description: overrides.key,
  qtyMicro: 1_000_000,
  unit: 'ea',
  unitPriceCents: 1000,
  ...overrides,
});

describe('re-pricing a quote', () => {
  it('refreshes quantities from the current geometry but keeps the quoted unit rate', () => {
    const quoted = [line({ key: 'sheet', qtyMicro: 10_000_000, unitPriceCents: 8_500 })];
    const current = [line({ key: 'sheet', qtyMicro: 14_000_000, unitPriceCents: 9_900 })];

    expect(repriceLineStructure(quoted, current)).toEqual([
      line({ key: 'sheet', qtyMicro: 14_000_000, unitPriceCents: 8_500 }),
    ]);
  });

  it('follows the quote line order and appends lines the current roof added', () => {
    const quoted = [line({ key: 'labour' }), line({ key: 'sheet' })];
    const current = [line({ key: 'sheet' }), line({ key: 'ridge' }), line({ key: 'labour' })];

    expect(repriceLineStructure(quoted, current).map((entry) => entry.key)).toEqual(['labour', 'sheet', 'ridge']);
  });

  it('drops quoted lines that the current geometry no longer needs', () => {
    const quoted = [line({ key: 'old-flashing' }), line({ key: 'sheet' })];
    const current = [line({ key: 'sheet' })];

    expect(repriceLineStructure(quoted, current).map((entry) => entry.key)).toEqual(['sheet']);
  });

  it('uses current pricing when the unit changed, because the quoted rate no longer applies', () => {
    const quoted = [line({ key: 'sheet', unit: 'ea', unitPriceCents: 8_500 })];
    const current = [line({ key: 'sheet', unit: 'm', unitPriceCents: 9_900 })];

    expect(repriceLineStructure(quoted, current)[0]).toMatchObject({ unit: 'm', unitPriceCents: 9_900 });
  });
});
