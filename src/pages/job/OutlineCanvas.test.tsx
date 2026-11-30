import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { OutlinePoint } from '@/domain/outline';
import { divideOutline, type PlaneDraft } from '@/domain/roofPlanes';
import { OutlineCanvas } from './OutlineCanvas';

const OUTLINE: OutlinePoint[] = [
  { xMm: 0, yMm: 0 },
  { xMm: 6000, yMm: 0 },
  { xMm: 6000, yMm: 4000 },
  { xMm: 0, yMm: 4000 },
];

const PLANES: PlaneDraft[] = divideOutline(OUTLINE, 'gable', { pitchMicrodeg: 22_500_000, fall: 'south' });

const noop = () => undefined;

function draw(overrides: Partial<Parameters<typeof OutlineCanvas>[0]> = {}) {
  return renderToStaticMarkup(
    <OutlineCanvas
      outline={OUTLINE}
      planes={PLANES}
      features={[]}
      proposal={null}
      showProposal
      selectedPlaneId={null}
      selectedVertex={null}
      mode="edit"
      gridMm={100}
      onTracePoint={noop}
      onPlaneSelect={noop}
      onVertexSelect={noop}
      onVertexMove={noop}
      onEdgeInsert={noop}
      onNudge={noop}
      {...overrides}
    />,
  );
}

describe('the roof drawing', () => {
  it('draws every plane with its pitch, fall and plan area', () => {
    const markup = draw();
    for (const plane of PLANES) {
      expect(markup).toContain(`data-testid="plane-${plane.id}"`);
    }
    expect(markup).toContain('22.5° south');
    expect(markup).toContain('m² plan');
  });

  it('puts a handle on every corner so a corner can be dragged', () => {
    const markup = draw();
    for (let index = 0; index < OUTLINE.length; index += 1) {
      expect(markup).toContain(`data-testid="vertex-${index}"`);
    }
    expect(markup).not.toContain('data-testid="vertex-4"');
  });

  it('shows the AI proposal only when asked, and never in place of the real geometry', () => {
    const proposal = { outline: OUTLINE.map((point) => ({ xMm: point.xMm - 200, yMm: point.yMm })), planes: PLANES };
    expect(draw({ proposal })).toContain('data-testid="ai-proposal"');
    expect(draw({ proposal, showProposal: false })).not.toContain('data-testid="ai-proposal"');
    expect(draw({ proposal: null })).not.toContain('data-testid="ai-proposal"');
  });

  it('marks the selected plane so the operator can tell which one they are editing', () => {
    const selected = draw({ selectedPlaneId: PLANES[0].id });
    expect(selected).toContain('stroke="#1d4ed8"');
    expect(draw()).not.toContain('stroke="#1d4ed8"');
  });

  it('draws an empty canvas rather than failing before an outline exists', () => {
    const markup = draw({ outline: [], planes: [], mode: 'trace' });
    expect(markup).toContain('Roof plan');
    expect(markup).not.toContain('data-testid="vertex-0"');
  });

  it('says which edge kinds the geometry found when a plane is selected', () => {
    const markup = draw({
      selectedPlaneId: PLANES[0].id,
      features: [
        {
          key: 'ridge',
          kind: 'ridge',
          planes: [PLANES[0].id],
          from: { xMm: 0, yMm: 2000 },
          to: { xMm: 6000, yMm: 2000 },
          lengthMm: 6000,
          source: 'DERIVED',
          uncertain: false,
        },
      ],
    });
    expect(markup).toContain('>ridge<');
  });
});
