import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * A phone cannot show seven columns side by side, so these tables stack into labelled blocks below
 * 520px. The stacking only works when every table opts in and its cells carry the label they are
 * shown under — a table added without either silently pushes its columns off the screen again.
 */
const SCREENS = [
  'src/pages/Dashboard.tsx',
  'src/pages/Jobs.tsx',
  'src/pages/Customers.tsx',
  'src/pages/job/MeasureTab.tsx',
  'src/pages/job/RoofTab.tsx',
  'src/pages/job/LayoutTab.tsx',
  'src/pages/job/MaterialsTab.tsx',
];

describe('wide data tables on a phone', () => {
  it.each(SCREENS)('%s stacks every table and labels its cells', (file) => {
    const source = readFileSync(file, 'utf8');
    const plain = [...source.matchAll(/<table className="data(?! stack)"/g)];
    const stacked = [...source.matchAll(/<table className="data stack"/g)];

    expect(plain, `${file} has a table that does not stack`).toHaveLength(0);
    expect(stacked.length, `${file} has no stacked table`).toBeGreaterThan(0);
    expect(source).toContain('data-label=');
  });
});
