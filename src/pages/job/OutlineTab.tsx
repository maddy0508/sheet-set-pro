import { useEffect, useMemo, useState } from 'react';
import { useStore } from '@/data/store';
import { proposeGeometry } from '@/domain/aiProposal';
import {
  acceptedRevision,
  buildRevision,
  compareRevisions,
  revisionHistory,
  type AiProposal,
  type GeometryProvenance,
} from '@/domain/geometryRevision';
import {
  OutlineEditError,
  insertVertexOnEdge,
  moveVertex,
  removeVertex,
  validateOutline,
  type OutlinePoint,
} from '@/domain/outline';
import {
  PlaneEditError,
  applyFeatureOverrides,
  divideOutline,
  geometryReadiness,
  joinPlanes,
  planeFeatures,
  planeGeometry,
  removePlane,
  setPlaneFall,
  setPlanePitch,
  splitPlane,
  type DivideStrategy,
  type PlaneDraft,
  type PlaneFeatureKind,
} from '@/domain/roofPlanes';
import { FALL_DIRECTIONS, type Fall } from '@/domain/roof3d';
import { degToMicro, formatAreaM2, formatMm, microToDeg } from '@/domain/units';
import { Badge, Card, Field, Notice, SelectInput, TextInput, UnitInput } from '@/ui';
import { OutlineCanvas } from './OutlineCanvas';
import { geometrySummary, planeRows, revisionSummary } from './outlineView';
import type { JobTabProps } from './types';

/**
 * The roof outline editor.
 *
 * Order of work, because each step depends on the one before it:
 *   1. get an outline — trace it, or take the AI proposal from the aerial tab;
 *   2. correct its corners until it matches the roof;
 *   3. divide it into planes and set each plane's pitch and fall;
 *   4. save the result as a revision, then accept the one the job is measured from.
 *
 * Nothing here invents a pitch, a plane or an outline: every value comes from the operator or
 * from a calibrated proposal, and an uncalibrated proposal is shown but never measured.
 */

type Working = {
  outline: OutlinePoint[];
  planes: PlaneDraft[];
  aiProposal: AiProposal | null;
  provenance: GeometryProvenance;
  overrides: { key: string; kind: PlaneFeatureKind }[];
  edits: number;
};

const MANUAL_PROVENANCE: GeometryProvenance = {
  kind: 'manual',
  imageRef: null,
  imageWidthPx: null,
  imageHeightPx: null,
  groundSampleMmPerPx: null,
  crsEpsg: null,
  georeferencing: 'none',
  controlPointResidualRm: null,
  aiModels: [],
  capturedAt: null,
  imagery: null,
  method: 'Outline traced on site in the roof outline editor.',
};

const FEATURE_KINDS: PlaneFeatureKind[] = ['ridge', 'hip', 'valley', 'eave', 'barge', 'apron', 'box_gutter'];

export function OutlineTab({ job, planes }: JobTabProps) {
  const { state, actions } = useStore();
  const revisions = useMemo(() => revisionHistory(state.geometryRevisions, job.id), [state.geometryRevisions, job.id]);
  const accepted = useMemo(() => acceptedRevision(state.geometryRevisions, job.id), [state.geometryRevisions, job.id]);

  const [working, setWorking] = useState<Working | null>(null);
  const [past, setPast] = useState<Working[]>([]);
  const [future, setFuture] = useState<Working[]>([]);
  const [mode, setMode] = useState<'edit' | 'trace'>('edit');
  const [gridMm, setGridMm] = useState(100);
  const [pitchDeg, setPitchDeg] = useState('22.5');
  const [fall, setFall] = useState<Fall>('south');
  const [strategy, setStrategy] = useState<DivideStrategy>('gable');
  const [selectedPlane, setSelectedPlane] = useState<string | null>(null);
  const [selectedVertex, setSelectedVertex] = useState<number | null>(null);
  const [showProposal, setShowProposal] = useState(true);
  const [proposalNote, setProposalNote] = useState<{ blockers: string[]; warnings: string[] } | null>(null);
  const [message, setMessage] = useState<{ tone: 'ok' | 'bad'; text: string } | null>(null);
  const [compareWith, setCompareWith] = useState<string | null>(null);
  const [splitAt, setSplitAt] = useState('');

  // Start from the accepted revision if the job has one, otherwise from an AI proposal that
  // was handed over by the aerial tab, otherwise empty and ready to trace.
  useEffect(() => {
    if (working) return;
    if (accepted) {
      setWorking({
        outline: accepted.outline,
        planes: accepted.planes,
        aiProposal: accepted.aiProposal,
        provenance: accepted.provenance,
        overrides: [],
        edits: accepted.operatorEdits,
      });
      return;
    }
    const staged = actions.takeStagedAerialOutline(job.id);
    if (!staged) return;
    if (staged.manualOutlineMm && staged.manualOutlineMm.length >= 3) {
      const capture = staged.capture ?? null;
      setWorking({
        outline: staged.manualOutlineMm,
        planes: [],
        aiProposal: null,
        provenance: {
          kind: 'aerial',
          imageRef: capture?.reference ?? staged.imageRef,
          imageWidthPx: capture?.widthPx ?? null,
          imageHeightPx: capture?.heightPx ?? null,
          groundSampleMmPerPx: capture?.groundSampleMmPerPx ?? null,
          crsEpsg: null,
          georeferencing: 'declared_gsd',
          controlPointResidualRm: null,
          aiModels: [],
          capturedAt: capture?.capturedAt ?? null,
          imagery: staged.imagery,
          method: [
            'Outline traced by the operator on the captured view.',
            ...(capture?.lines ?? []),
          ].join(' '),
        },
        overrides: [],
        edits: 0,
      });
      setMode('edit');
      return;
    }
    if (!staged.analysis || !staged.candidateId) return;
    const proposal = proposeGeometry({
      analysis: staged.analysis,
      candidateId: staged.candidateId,
      transform: staged.transform,
      pitchMicrodeg: null,
      fall,
      imagery: staged.imagery,
    });
    setProposalNote({ blockers: proposal.blockers.map((blocker) => blocker.message), warnings: proposal.warnings });
    if (proposal.outline) {
      setWorking({
        outline: proposal.outline,
        planes: [],
        aiProposal: { outline: proposal.outline, planes: proposal.planes, models: proposal.provenance.aiModels },
        provenance: proposal.provenance,
        overrides: [],
        edits: 0,
      });
      setMode('edit');
    }
  }, [accepted, actions, fall, job.id, working]);

  const features = useMemo(
    () => (working ? applyFeatureOverrides(planeFeatures(working.planes), working.overrides) : []),
    [working],
  );
  const readiness = useMemo(
    () => (working ? geometryReadiness(working.outline, working.planes) : { state: 'BLOCKED' as const, blocking: [], warnings: [] }),
    [working],
  );
  const summary = useMemo(() => geometrySummary(working?.outline ?? [], working?.planes ?? []), [working]);
  const rows = useMemo(() => planeRows(working?.planes ?? [], features), [features, working]);

  function apply(next: Partial<Working>, record = true) {
    if (!working) return;
    const updated: Working = { ...working, ...next, edits: record ? working.edits + 1 : working.edits };
    if (record) {
      setPast((history) => [...history.slice(-30), working]);
      setFuture([]);
    }
    setWorking(updated);
  }

  function undo() {
    const previous = past[past.length - 1];
    if (!previous || !working) return;
    setPast((history) => history.slice(0, -1));
    setFuture((history) => [working, ...history]);
    setWorking(previous);
  }

  function redo() {
    const next = future[0];
    if (!next || !working) return;
    setFuture((history) => history.slice(1));
    setPast((history) => [...history, working]);
    setWorking(next);
  }

  function guard(action: () => void) {
    try {
      action();
      setMessage(null);
    } catch (error) {
      if (error instanceof OutlineEditError || error instanceof PlaneEditError) {
        setMessage({ tone: 'bad', text: error.message });
        return;
      }
      setMessage({ tone: 'bad', text: error instanceof Error ? error.message : 'That change could not be made.' });
    }
  }

  function tracePoint(point: OutlinePoint) {
    if (!working) return;
    if (working.outline.length >= 3) {
      const first = working.outline[0];
      if (Math.abs(first.xMm - point.xMm) <= gridMm && Math.abs(first.yMm - point.yMm) <= gridMm) {
        // Clicking the first corner again closes the outline.
        setMode('edit');
        return;
      }
    }
    apply({ outline: [...working.outline, point] });
  }

  function divide() {
    if (!working) return;
    const pitch = Number(pitchDeg);
    if (!Number.isFinite(pitch) || pitch < 0 || pitch >= 90) {
      setMessage({ tone: 'bad', text: 'Enter a pitch between 0 and 89 degrees.' });
      return;
    }
    guard(() =>
      apply({
        planes: divideOutline(working.outline, strategy, { pitchMicrodeg: degToMicro(pitch), fall }),
        provenance: working.provenance,
      }),
    );
  }

  function scalePitch(plane: PlaneDraft, value: string, direction: 'up' | 'down') {
    const current = microToDeg(plane.pitchMicrodeg);
    const base = Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : current;
    guard(() => apply({ planes: setPlanePitch(working!.planes, plane.id, degToMicro(direction === 'up' ? base + 0.5 : Math.max(0, base - 0.5))) }));
  }

  function saveDraft() {
    if (!working) return;
    const result = actions.saveGeometryRevision(job.id, {
      outline: working.outline,
      planes: working.planes,
      provenance: working.provenance,
      aiProposal: working.aiProposal,
      operatorEdits: working.edits,
      featureOverrides: working.overrides,
    });
    setMessage(
      result.ok
        ? { tone: 'ok', text: `Revision ${result.revision?.revision} saved as a draft.` }
        : { tone: 'bad', text: result.message ?? 'The geometry could not be saved.' },
    );
  }

  function accept(revisionId: string) {
    const result = actions.acceptGeometryRevision(revisionId);
    setMessage(
      result.ok
        ? { tone: 'ok', text: 'Accepted. The roof, the layout and the quantities now use this geometry.' }
        : { tone: 'bad', text: result.message ?? 'The geometry could not be accepted.' },
    );
  }

  const draft = useMemo(() => {
    if (!working || working.outline.length < 3) return null;
    try {
      return buildRevision({
        id: 'preview',
        jobId: job.id,
        revision: 0,
        outline: working.outline,
        planes: working.planes,
        provenance: working.provenance,
        aiProposal: working.aiProposal,
        operatorEdits: working.edits,
        createdAt: new Date().toISOString(),
        featureOverrides: working.overrides,
      });
    } catch {
      return null;
    }
  }, [job.id, working]);

  const comparisonTarget = compareWith ? revisions.find((revision) => revision.id === compareWith) ?? null : null;
  const comparison = comparisonTarget && draft ? compareRevisions(comparisonTarget, draft) : null;

  const outlineReport = working ? validateOutline(working.outline) : null;

  return (
    <div className="grid" style={{ gap: 16 }}>
      <Notice tone={accepted ? 'info' : 'warn'}>
        {accepted ? (
          <>
            The job is measured from <strong>revision {accepted.revision}</strong> ({formatAreaM2(accepted.metrics.slopeAreaMm2)} of
            roof, {accepted.metrics.planeCount} planes). Saving a new revision does not change the job until you accept it.
          </>
        ) : planes.length > 0 ? (
          <>
            This job has roof planes but no accepted outline. The planes stay the calculated geometry until you accept an outline
            here.
          </>
        ) : (
          <>No roof geometry yet. Trace the outline, or take an AI proposal from the Aerial &amp; AI tab.</>
        )}
      </Notice>

      {message ? <Notice tone={message.tone === 'ok' ? 'ok' : 'danger'}>{message.text}</Notice> : null}
      {proposalNote && (proposalNote.blockers.length > 0 || proposalNote.warnings.length > 0) ? (
        <Notice tone={proposalNote.blockers.length > 0 ? 'warn' : 'info'}>
          <strong>From the aerial analysis.</strong>{' '}
          {[...proposalNote.blockers, ...proposalNote.warnings].join(' ')}
        </Notice>
      ) : null}

      <div className="grid grid-sidebar">
        <Card
          title="Roof outline"
          subtitle="Drag a corner to move it, click an edge to add one, click a plane to select it."
          action={
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-secondary btn-sm" onClick={undo} disabled={past.length === 0}>
                Undo
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={redo} disabled={future.length === 0}>
                Redo
              </button>
              <button
                type="button"
                className={mode === 'trace' ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm'}
                onClick={() => {
                  if (mode === 'trace') {
                    setMode('edit');
                    return;
                  }
                  if (!working) {
                    setWorking({
                      outline: [],
                      planes: [],
                      aiProposal: null,
                      provenance: MANUAL_PROVENANCE,
                      overrides: [],
                      edits: 0,
                    });
                  }
                  setMode('trace');
                }}
              >
                {mode === 'trace' ? 'Tracing — click corners' : 'Trace outline'}
              </button>
            </div>
          }
        >
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 12 }}>
            <Field label="Grid">
              <SelectInput value={String(gridMm)} onChange={(event) => setGridMm(Number(event.target.value))}>
                <option value="0">Off</option>
                <option value="10">10 mm</option>
                <option value="50">50 mm</option>
                <option value="100">100 mm</option>
                <option value="250">250 mm</option>
              </SelectInput>
            </Field>
            <label className="small faint" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <input type="checkbox" checked={showProposal} onChange={(event) => setShowProposal(event.target.checked)} />
              Show the AI proposal
            </label>
            {selectedVertex !== null ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => guard(() => apply({ outline: removeVertex(working!.outline, selectedVertex), planes: working!.planes }))}
              >
                Delete corner {selectedVertex + 1}
              </button>
            ) : null}
            <span className="small faint">
              {working ? `${working.outline.length} corners · ${summary.perimeterM} m perimeter` : 'No outline'}
            </span>
          </div>

          <OutlineCanvas
            outline={working?.outline ?? []}
            planes={working?.planes ?? []}
            features={features}
            proposal={working?.aiProposal ? { outline: working.aiProposal.outline, planes: working.aiProposal.planes } : null}
            showProposal={showProposal}
            selectedPlaneId={selectedPlane}
            selectedVertex={selectedVertex}
            mode={mode}
            gridMm={gridMm}
            onTracePoint={tracePoint}
            onPlaneSelect={setSelectedPlane}
            onVertexSelect={setSelectedVertex}
            onVertexMove={(index, point) =>
              guard(() => apply({ outline: moveVertex(working!.outline, index, point) }, true))
            }
            onEdgeInsert={(edgeIndex, point) =>
              guard(() => {
                const inserted = insertVertexOnEdge(working!.outline, edgeIndex, point, gridMm || 300);
                apply({ outline: inserted.points });
                setSelectedVertex(inserted.vertexIndex);
              })
            }
            onNudge={(dx, dy) => {
              if (selectedVertex === null || !working) return;
              const current = working.outline[selectedVertex];
              guard(() => apply({ outline: moveVertex(working.outline, selectedVertex, { xMm: current.xMm + dx, yMm: current.yMm + dy }) }));
            }}
          />

          {outlineReport && !outlineReport.isValid ? (
            <div style={{ marginTop: 10 }}>
              <Notice tone="danger">{outlineReport.issues.filter((issue) => issue.severity === 'blocking').map((issue) => issue.message).join(' ')}</Notice>
            </div>
          ) : null}
        </Card>

        <div className="grid" style={{ gap: 16 }}>
          <Card title="Planes" subtitle="Each plane is one surface, with its own pitch and fall.">
            <div className="grid grid-3" style={{ gap: 10, marginBottom: 12 }}>
              <Field label="Pitch (°)">
                <TextInput value={pitchDeg} onChange={(event) => setPitchDeg(event.target.value)} inputMode="decimal" />
              </Field>
              <Field label="Falls">
                <SelectInput value={fall} onChange={(event) => setFall(event.target.value as Fall)}>
                  {FALL_DIRECTIONS.map((direction) => (
                    <option key={direction} value={direction}>
                      {direction}
                    </option>
                  ))}
                </SelectInput>
              </Field>
              <Field label="Divide as">
                <SelectInput value={strategy} onChange={(event) => setStrategy(event.target.value as DivideStrategy)}>
                  <option value="skillion">Skillion</option>
                  <option value="gable">Gable</option>
                  <option value="hip">Hip</option>
                </SelectInput>
              </Field>
            </div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={divide}
              disabled={!working || working.outline.length < 3}
            >
              Divide the outline
            </button>

            {rows.length > 0 ? (
              <div style={{ marginTop: 14, display: 'grid', gap: 8 }}>
                {rows.map((row) => {
                  const plane = working!.planes.find((candidate) => candidate.id === row.id)!;
                  return (
                    <div
                      key={row.id}
                      onClick={() => setSelectedPlane(row.id)}
                      style={{
                        border: `1px solid ${selectedPlane === row.id ? '#1d4ed8' : 'var(--line)'}`,
                        borderRadius: 8,
                        padding: 10,
                        cursor: 'pointer',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' }}>
                        <strong>{row.id}</strong>
                        <span className="small faint">
                          {row.planAreaM2} m² plan · {row.roofAreaM2} m² roof
                        </span>
                      </div>
                      <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', marginTop: 8 }}>
                        <Field label="Pitch (°)">
                          <TextInput
                            value={microToDeg(plane.pitchMicrodeg).toFixed(1)}
                            onClick={(event) => event.stopPropagation()}
                            onChange={(event) =>
                              guard(() => {
                                const value = Number(event.target.value);
                                if (!Number.isFinite(value) || value < 0 || value >= 90) return;
                                apply({ planes: setPlanePitch(working!.planes, plane.id, degToMicro(value)) });
                              })
                            }
                            inputMode="decimal"
                          />
                        </Field>
                        <Field label="Falls">
                          <SelectInput
                            value={plane.fall}
                            onClick={(event) => event.stopPropagation()}
                            onChange={(event) => guard(() => apply({ planes: setPlaneFall(working!.planes, plane.id, event.target.value as Fall) }))}
                          >
                            {FALL_DIRECTIONS.map((direction) => (
                              <option key={direction} value={direction}>
                                {direction}
                              </option>
                            ))}
                          </SelectInput>
                        </Field>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={(event) => {
                            event.stopPropagation();
                            scalePitch(plane, String(microToDeg(plane.pitchMicrodeg)), 'up');
                          }}
                          title="Half a degree steeper"
                        >
                          +
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={(event) => {
                            event.stopPropagation();
                            scalePitch(plane, String(microToDeg(plane.pitchMicrodeg)), 'down');
                          }}
                          title="Half a degree shallower"
                        >
                          −
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={working!.planes.length < 2}
                          onClick={(event) => {
                            event.stopPropagation();
                            const other = working!.planes.find((candidate) => candidate.id !== plane.id && planeGeometry(candidate));
                            if (!other) return;
                            guard(() => apply({ planes: joinPlanes(working!.planes, plane.id, other.id) }));
                          }}
                        >
                          Join
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={(event) => {
                            event.stopPropagation();
                            guard(() => apply({ planes: removePlane(working!.planes, plane.id) }));
                          }}
                        >
                          Remove
                        </button>
                      </div>
                      {row.edges ? <div className="small faint" style={{ marginTop: 6 }}>{row.edges}</div> : null}
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="small faint" style={{ marginTop: 12 }}>
                No planes yet. Divide the outline, then correct each plane.
              </p>
            )}
          </Card>

          <Card title="Split a plane" subtitle="Across the fall makes a ridge; along the fall divides a panel.">
            <div style={{ display: 'flex', gap: 10, alignItems: 'flex-end', flexWrap: 'wrap' }}>
              <Field label="At (mm from the edge)">
                <UnitInput
                  value={splitAt}
                  onChange={(event) => setSplitAt(event.target.value)}
                  unit="mm"
                  inputMode="numeric"
                  placeholder="e.g. 2000"
                />
              </Field>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={!selectedPlane || splitAt.trim() === ''}
                onClick={() =>
                  guard(() => {
                    const plane = working!.planes.find((candidate) => candidate.id === selectedPlane);
                    if (!plane) return;
                    const bounds = plane.boundary.reduce(
                      (box, point) => ({
                        minXMm: Math.min(box.minXMm, point.xMm),
                        maxXMm: Math.max(box.maxXMm, point.xMm),
                        minYMm: Math.min(box.minYMm, point.yMm),
                        maxYMm: Math.max(box.maxYMm, point.yMm),
                      }),
                      { minXMm: Infinity, maxXMm: -Infinity, minYMm: Infinity, maxYMm: -Infinity },
                    );
                    const acrossFall = plane.fall === 'north' || plane.fall === 'south' ? 'horizontal' : 'vertical';
                    const start = acrossFall === 'horizontal' ? bounds.minYMm : bounds.minXMm;
                    apply({ planes: splitPlane(working!.planes, plane.id, acrossFall, start + Number(splitAt)) });
                  })
                }
              >
                Split across the fall
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={!selectedPlane || splitAt.trim() === ''}
                onClick={() =>
                  guard(() => {
                    const plane = working!.planes.find((candidate) => candidate.id === selectedPlane);
                    if (!plane) return;
                    const bounds = plane.boundary.reduce(
                      (box, point) => ({
                        minXMm: Math.min(box.minXMm, point.xMm),
                        maxXMm: Math.max(box.maxXMm, point.xMm),
                        minYMm: Math.min(box.minYMm, point.yMm),
                        maxYMm: Math.max(box.maxYMm, point.yMm),
                      }),
                      { minXMm: Infinity, maxXMm: -Infinity, minYMm: Infinity, maxYMm: -Infinity },
                    );
                    const alongFall = plane.fall === 'north' || plane.fall === 'south' ? 'vertical' : 'horizontal';
                    const start = alongFall === 'vertical' ? bounds.minXMm : bounds.minYMm;
                    apply({ planes: splitPlane(working!.planes, plane.id, alongFall, start + Number(splitAt)) });
                  })
                }
              >
                Split along the fall
              </button>
            </div>
            <p className="small faint" style={{ marginTop: 8 }}>
              Select a plane in the list above first. A split keeps the shared boundary, so the two halves still meet.
            </p>
          </Card>

          <Card title="Checks" subtitle="What stops this roof being measured and priced.">
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 10 }}>
              <Badge tone={readiness.state === 'READY' ? 'ok' : 'warn'}>{readiness.state === 'READY' ? 'Ready' : 'Blocked'}</Badge>
              <span className="small faint">
                {summary.planeCount} planes · {summary.roofAreaM2} m² roof · pitch {summary.pitch}
              </span>
            </div>
            {readiness.blocking.length === 0 ? (
              <p className="small faint">Every plane is a shape the model can draw, and together they cover the outline once.</p>
            ) : (
              <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>
                {readiness.blocking.map((item, index) => (
                  <li key={index}>{item}</li>
                ))}
              </ul>
            )}
            {features.length > 0 ? (
              <div style={{ marginTop: 12 }}>
                <div className="small faint" style={{ marginBottom: 6 }}>
                  Edges the geometry found. Correct any the drawing cannot settle.
                </div>
                <div style={{ display: 'grid', gap: 6, maxHeight: 220, overflow: 'auto' }}>
                  {features.map((feature) => (
                    <div key={feature.key} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      <SelectInput
                        value={feature.kind}
                        onChange={(event) =>
                          apply({
                            overrides: [
                              ...working!.overrides.filter((override) => override.key !== feature.key),
                              { key: feature.key, kind: event.target.value as PlaneFeatureKind },
                            ],
                          })
                        }
                      >
                        {FEATURE_KINDS.map((kind) => (
                          <option key={kind} value={kind}>
                            {kind}
                          </option>
                        ))}
                      </SelectInput>
                      <span className="small faint">
                        {formatMm(feature.lengthMm)} · {feature.planes.join(' + ')}
                        {feature.uncertain ? ' · proposed' : ''}
                        {feature.source === 'OPERATOR' ? ' · corrected' : ''}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </Card>

          <Card title="Revisions" subtitle="Each save is kept; the accepted one is what the job is measured from.">
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
              <button type="button" className="btn btn-primary btn-sm" onClick={saveDraft} disabled={!draft}>
                Save as revision
              </button>
              {draft ? (
                <span className="small faint">Next: revision {(revisions[0]?.revision ?? 0) + 1}</span>
              ) : (
                <span className="small faint">Add an outline with at least three corners to save.</span>
              )}
            </div>
            {revisions.length === 0 ? (
              <p className="small faint">No revisions yet.</p>
            ) : (
              <div style={{ display: 'grid', gap: 8 }}>
                {revisionSummary(revisions).map((row) => {
                  const revision = revisions.find((entry) => entry.id === row.id)!;
                  return (
                    <div key={row.id} style={{ border: '1px solid var(--line)', borderRadius: 8, padding: 10 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' }}>
                        <strong>{row.title}</strong>
                        <Badge tone={row.state === 'ACCEPTED' ? 'ok' : row.state === 'SUPERSEDED' ? 'neutral' : 'warn'}>
                          {row.state.toLowerCase()}
                        </Badge>
                      </div>
                      <div className="small faint">{row.detail}</div>
                      <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={revision.state !== 'DRAFT'}
                          onClick={() => accept(row.id)}
                        >
                          Accept
                        </button>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setCompareWith(row.id)}>
                          Compare
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => {
                            setWorking({
                              outline: revision.outline,
                              planes: revision.planes,
                              aiProposal: revision.aiProposal,
                              provenance: revision.provenance,
                              overrides: [],
                              edits: revision.operatorEdits,
                            });
                            setPast([]);
                            setFuture([]);
                            setMessage({ tone: 'ok', text: `Revision ${revision.revision} loaded into the editor.` });
                          }}
                        >
                          Open
                        </button>
                        {revision.state === 'DRAFT' ? (
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => {
                              const result = actions.deleteGeometryDraft(row.id);
                              setMessage(
                                result.ok
                                  ? { tone: 'ok', text: 'Draft deleted.' }
                                  : { tone: 'bad', text: result.message ?? 'The draft could not be deleted.' },
                              );
                            }}
                          >
                            Delete draft
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            {comparison ? (
              <div style={{ marginTop: 12 }}>
                <div className="small faint" style={{ marginBottom: 4 }}>
                  Compared with revision {comparisonTarget?.revision}: {comparison.summary.join('; ')}.
                </div>
                {working?.aiProposal ? (
                  <div className="small faint">
                    The AI proposed {working.aiProposal.planes.length} plane
                    {working.aiProposal.planes.length === 1 ? '' : 's'}; this outline has {working.planes.length}.
                  </div>
                ) : null}
              </div>
            ) : null}
          </Card>
        </div>
      </div>
    </div>
  );
}
