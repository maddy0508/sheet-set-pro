import { useCallback, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useStore } from '@/data/store';
import {
  AiContractError,
  AiServiceUnavailable,
  analyseRoofImage,
  type AiHealth,
  type AnalysisResult,
} from '@/data/aiService';
import { transformFromDeclaredGsd } from '@/domain/geo';
import {
  candidateToPlanMm,
  captureGrade,
  captureProvenanceLines,
  captureReference,
  captureSizeMm,
  type MapCapture,
} from '@/domain/mapCapture';
import { describeImagery, imageryIssues, type ImageryRecord } from '@/domain/imagery';
import { outlineAreaMm2, outlinePerimeterMm, validateOutline, type OutlinePoint } from '@/domain/outline';
import { formatAreaM2, formatMm } from '@/domain/units';
import { Badge, Card, Field, Notice } from '@/ui';
import { OutlineCanvas } from './OutlineCanvas';
import type { Job } from '@/data/types';

/**
 * A captured aerial view, and the roof traced on it.
 *
 * Everything here works in the capture's own pixels-turned-millimetres frame: the raster has a
 * fixed ground sample distance, so a point on the picture is a point on the ground. The AI can
 * propose an outline from that picture; the operator can trace one by hand; either way the
 * outline is only a *proposal* until it is saved as a revision and accepted, and nothing here
 * calls the result order grade.
 */

type Props = {
  job: Job;
  capture: MapCapture;
  /** Where the imagery came from and what its licence allows, as the operator recorded it. */
  imagery: ImageryRecord;
  health: AiHealth | null;
  serviceUrl: string | null;
  onDiscard: () => void;
};

export function AerialWorkspace({ job, capture, imagery, health, serviceUrl, onDiscard }: Props) {
  const { actions } = useStore();
  const navigate = useNavigate();
  const [outline, setOutline] = useState<OutlinePoint[]>([]);
  const [past, setPast] = useState<OutlinePoint[][]>([]);
  const [mode, setMode] = useState<'edit' | 'trace'>('trace');
  const [selectedVertex, setSelectedVertex] = useState<number | null>(null);
  const [result, setResult] = useState<AnalysisResult | null>(null);
  const [selectedCandidate, setSelectedCandidate] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [recorded, setRecorded] = useState<string | null>(null);

  const size = useMemo(
    () => captureSizeMm(capture.widthPx, capture.heightPx, capture.groundSampleMmPerPx),
    [capture],
  );
  const grade = useMemo(() => captureGrade(capture), [capture]);
  const imageryReport = useMemo(() => imageryIssues(imagery), [imagery]);
  const gsdMm = capture.groundSampleMmPerPx;

  const report = useMemo(() => (outline.length >= 3 ? validateOutline(outline) : null), [outline]);
  const measurements = useMemo(() => {
    if (!report?.isValid || !report.isSimple) return null;
    return { areaMm2: outlineAreaMm2(outline), perimeterMm: outlinePerimeterMm(outline) };
  }, [outline, report]);
  const outlineIssues = useMemo(
    () => (report ? report.issues.filter((issue) => issue.severity !== 'info').map((issue) => issue.message) : []),
    [report],
  );

  const remember = useCallback((next: OutlinePoint[]) => {
    setPast((history) => [...history.slice(-29), outline]);
    setOutline(next);
  }, [outline]);

  function tracePoint(point: OutlinePoint) {
    remember([...outline, point]);
  }

  function moveVertex(index: number, point: OutlinePoint) {
    setOutline((current) => current.map((existing, at) => (at === index ? point : existing)));
  }

  function insertOnEdge(edgeIndex: number, point: OutlinePoint) {
    remember([...outline.slice(0, edgeIndex + 1), point, ...outline.slice(edgeIndex + 1)]);
  }

  function removeSelected() {
    if (selectedVertex === null) return;
    remember(outline.filter((_, index) => index !== selectedVertex));
    setSelectedVertex(null);
  }

  function undo() {
    setPast((history) => {
      if (history.length === 0) return history;
      setOutline(history[history.length - 1]);
      return history.slice(0, -1);
    });
  }

  async function detect() {
    if (!serviceUrl) return;
    setBusy(true);
    setError(null);
    setRecorded(null);
    try {
      const blob = await (await fetch(capture.imageUrl)).blob();
      const file = new File([blob], 'maptiler-capture.png', { type: 'image/png' });
      const analysis = await analyseRoofImage({
        baseUrl: serviceUrl,
        jobId: job.id,
        file,
        fileName: file.name,
        stages: ['detect', 'segment', 'features', 'classify'],
      });
      setResult(analysis);
      setSelectedCandidate(analysis.candidates[0]?.id ?? null);
      if (analysis.candidates.length === 0) {
        setError('The detector found no roof in this view. Trace the outline by hand.');
      }
    } catch (caught) {
      setResult(null);
      if (caught instanceof AiServiceUnavailable) {
        setError(`AI detection is unavailable: ${caught.reason}. Trace the roof by hand — that path always works.`);
      } else if (caught instanceof AiContractError) {
        setError(`The AI service replied with something unusable: ${caught.message}`);
      } else {
        setError(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      setBusy(false);
    }
  }

  /**
   * The detector answers in the pixels of the image it was given. If it worked on a resized copy,
   * the ground sample distance per *its* pixel is not the capture's, so the transform is scaled
   * rather than assumed equal.
   */
  function analysisTransform() {
    const width = result?.image?.widthPx ?? capture.widthPx;
    const ratio = width > 0 ? capture.widthPx / width : 1;
    return transformFromDeclaredGsd(gsdMm * ratio);
  }

  function useCandidate(id: string) {
    const candidate = result?.candidates.find((item) => item.id === id);
    setSelectedCandidate(id);
    if (!candidate?.outline) return;
    remember(
      candidateToPlanMm(candidate.outline, {
        captureWidthPx: capture.widthPx,
        analysisWidthPx: result?.image?.widthPx ?? null,
        groundSampleMmPerPx: gsdMm,
      }),
    );
  }

  const provenanceLines = useMemo(() => captureProvenanceLines(capture), [capture]);

  function recordEvidence() {
    if (!measurements) return;
    const evidence = actions.addEvidence(job.id, {
      sourceKind: 'aerial',
      note: [
        provenanceLines.join(' '),
        `Imagery: ${describeImagery(imagery)}.`,
        result
          ? `AI proposals from ${result.provenance.map((model) => `${model.name} ${model.version}`).join(', ') || 'no model recorded'};`
          : 'Outline traced by the operator on the captured view;',
        `outline reviewed by the operator: ${formatAreaM2(measurements.areaMm2)} plan area, ${formatMm(measurements.perimeterMm)} perimeter.`,
        'Plan area only: pitch is applied per plane in the Roof tab.',
      ].join(' '),
      accuracyClaimMm: Math.round(gsdMm),
      accuracyBasis: 'operator_estimate',
      isVerified: false,
    });
    setRecorded(evidence.id);
  }

  function sendToRoofEditor() {
    if (outline.length < 3) return;
    const reference = captureReference(capture);
    const fromAi = result && selectedCandidate ? { analysis: result, candidateId: selectedCandidate } : null;
    actions.stageAerialOutline({
      jobId: job.id,
      analysis: fromAi ? result : null,
      candidateId: fromAi ? selectedCandidate : null,
      transform: fromAi ? analysisTransform() : transformFromDeclaredGsd(gsdMm),
      imageRef: reference,
      imagery,
      manualOutlineMm: outline,
      capture: {
        provider: capture.provider,
        capturedAt: capture.capturedAt,
        widthPx: capture.widthPx,
        heightPx: capture.heightPx,
        groundSampleMmPerPx: gsdMm,
        reference,
        lines: provenanceLines,
      },
    });
    navigate(`/jobs/${job.id}?tab=outline`);
  }

  const aiReady = health?.status === 'ready';

  return (
    <Card
      title="Captured view"
      subtitle="Trace the roof on the imagery, or take the detector's proposal, then send it to the roof editor"
      action={
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <Badge tone="warn">ESTIMATE GRADE</Badge>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onDiscard}>
            Discard capture
          </button>
        </div>
      }
    >
      <div style={{ display: 'grid', gap: 12 }}>
        <div className="small faint" style={{ lineHeight: 1.6 }} data-testid="capture-provenance">
          {provenanceLines.map((line) => (
            <div key={line}>{line}</div>
          ))}
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <button
            type="button"
            className={`btn btn-sm ${mode === 'trace' ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => setMode('trace')}
          >
            Add points
          </button>
          <button
            type="button"
            className={`btn btn-sm ${mode === 'edit' ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => setMode('edit')}
          >
            Edit outline
          </button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={undo} disabled={past.length === 0}>
            Undo
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={removeSelected}
            disabled={selectedVertex === null}
          >
            Remove point
          </button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => remember([])} disabled={outline.length === 0}>
            Clear
          </button>
          <span className="small faint">
            {outline.length} point{outline.length === 1 ? '' : 's'} · tap to add, drag a corner to move, tap an edge to insert
          </span>
        </div>

        <OutlineCanvas
          background={{ url: capture.imageUrl, widthMm: size.widthMm, heightMm: size.heightMm }}
          outline={outline}
          planes={[]}
          features={[]}
          proposal={null}
          showProposal={false}
          selectedPlaneId={null}
          selectedVertex={selectedVertex}
          mode={mode}
          gridMm={100}
          onTracePoint={tracePoint}
          onPlaneSelect={() => undefined}
          onVertexSelect={setSelectedVertex}
          onVertexMove={moveVertex}
          onEdgeInsert={insertOnEdge}
          onNudge={(dx, dy) => {
            if (selectedVertex === null) return;
            const current = outline[selectedVertex];
            moveVertex(selectedVertex, { xMm: current.xMm + dx * 10, yMm: current.yMm + dy * 10 });
          }}
        />

        <div className="small faint">
          One outline per revision: send this roof, then capture the view again for another building on the property.
        </div>

        <div className="small" data-testid="capture-measurement">
          {measurements ? (
            <>
              Plan area <strong>{formatAreaM2(measurements.areaMm2)}</strong> · perimeter{' '}
              <strong>{formatMm(measurements.perimeterMm)}</strong> · {Math.round(gsdMm)} mm per pixel ·{' '}
              {grade.atNativeResolution ? 'native zoom' : 'zoomed past native imagery'}
            </>
          ) : (
            <span className="faint">Three or more points that do not cross are needed before an area is shown.</span>
          )}
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-secondary" onClick={() => void detect()} disabled={!serviceUrl || busy || !aiReady}>
            {busy ? 'Detecting…' : 'Detect roofs in this view'}
          </button>
          <button type="button" className="btn btn-secondary" onClick={recordEvidence} disabled={!measurements}>
            Record as aerial evidence
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={sendToRoofEditor}
            disabled={outline.length < 3 || imageryReport.blocking.length > 0}
            title={
              imageryReport.blocking.length > 0
                ? 'Record where the imagery came from and what its licence allows before carrying this outline into the roof editor'
                : 'Carry this outline into the roof editor, where pitch and planes are decided'
            }
          >
            Send to roof editor
          </button>
        </div>

        {imageryReport.blocking.length > 0 && (
          <Notice tone="danger">
            <div className="small">This capture cannot become a measurement source yet:</div>
            {imageryReport.blocking.map((issue) => (
              <div key={issue} className="small">
                · {issue}
              </div>
            ))}
          </Notice>
        )}
        {imageryReport.warnings.length > 0 && (
          <Notice tone="warn">
            {imageryReport.warnings.map((issue) => (
              <div key={issue} className="small">
                · {issue}
              </div>
            ))}
          </Notice>
        )}
        {!aiReady && (
          <Notice tone="warn">
            AI detection is unavailable, so the detector is disabled. Manual tracing above is the supported path and
            works without any service.
          </Notice>
        )}
        {outlineIssues.length > 0 && (
          <Notice tone="warn">
            {outlineIssues.map((issue) => (
              <div key={issue}>· {issue}</div>
            ))}
          </Notice>
        )}
        {error && <Notice tone="danger">{error}</Notice>}
        {recorded && (
          <div className="small" data-testid="capture-recorded">
            Recorded as unverified aerial evidence. It will not raise the measurement grade: only an on-site measurement
            can do that.
          </div>
        )}

        {result && result.candidates.length > 0 && (
          <Field label="Detector proposals" hint="Pick one to place its outline on the imagery, then correct it by hand">
            <ul className="plain" style={{ margin: 0, padding: 0, listStyle: 'none' }}>
              {result.candidates.map((candidate) => (
                <li key={candidate.id} style={{ marginBottom: 4 }}>
                  <button
                    type="button"
                    className={`btn btn-sm ${selectedCandidate === candidate.id ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => useCandidate(candidate.id)}
                    disabled={!candidate.outline}
                  >
                    {candidate.id} · {candidate.label} · {Math.round(candidate.score * 100)}%
                    {candidate.outline ? '' : ' · no outline'}
                  </button>
                </li>
              ))}
            </ul>
          </Field>
        )}
      </div>
    </Card>
  );
}
