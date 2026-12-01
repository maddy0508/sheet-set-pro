import { useMemo } from 'react';
import { useStore } from '@/data/store';
import { formatAreaM2, formatMm, microToDeg, fingerprint } from '@/domain/units';
import { FLASHING_RULE_VERSION } from '@/domain/flashingRules';
import { Badge, Card, Notice, Stat } from '@/ui';
import { IconAlert, IconCheck } from '@/ui/icons';
import type { JobTabProps } from './types';

export function LayoutTab({ job, computation, profile }: JobTabProps) {
  const { state, actions } = useStore();
  const snapshots = useMemo(() => state.snapshots.filter((s) => s.jobId === job.id), [state.snapshots, job.id]);

  const record = () => {
    if (!computation.layout.ok) return;
    actions.recordSnapshot({
      jobId: job.id,
      inputFingerprint: fingerprint({
        planes: job.id,
        planeCount: computation.layout.planes.length,
        profile: profile?.id ?? null,
        revision: profile?.revision ?? null,
        overhangMm: job.gutterOverhangMm,
        planesOverhang: computation.planes.map((plane) => `${plane.ref}:${plane.eaveOverhangMm ?? ''}`),
      }),
      outputFingerprint: fingerprint(computation.layout.planes),
      engineVersion: computation.ruleVersion,
      totalSheets: computation.layout.totalSheets,
      totalSheetLengthMm: computation.layout.totalSheetLengthMm,
      areaMm2: computation.areaMm2,
      blockingIssues: computation.blockingCount,
      executedIn: 'client',
      isAuthoritative: false,
    });
  };

  return (
    <div className="grid" style={{ gap: 16 }}>
      <div className="grid grid-4">
        <Stat label="Total sheets" value={computation.layout.ok ? computation.layout.totalSheets : '—'} hint="Across all planes" />
        <Stat label="Total cut length" value={computation.layout.ok ? formatMm(computation.layout.totalSheetLengthMm) : '—'} hint="Sheet length x courses, all planes" />
        <Stat label="Effective cover" value={profile?.effectiveCoverMm ? `${profile.effectiveCoverMm} mm` : '—'} hint="Never the nominal width" />
        <Stat label="Max sheet length" value={profile?.maxLengthMm ? `${profile.maxLengthMm} mm` : '—'} hint="Drives splitting" />
      </div>

      {!computation.layout.ok ? (
        <Notice tone="danger" icon={<IconAlert />}>
          <strong>Layout cannot be computed.</strong> {computation.layout.reason} The calculation fails explicitly rather
          than substituting a default, because a guessed cover width produces a roof that is short.
        </Notice>
      ) : (
        <Card title="Sheet layout by plane" subtitle="Courses use effective cover width; segments respect maximum sheet length">
          <div className="table-wrap">
            <table className="data stack">
              <thead>
                <tr>
                  <th>Plane</th>
                  <th className="num">Courses</th>
                  <th className="num">Segments</th>
                  <th>Cut lengths</th>
                  <th className="num">Sheets</th>
                  <th className="num">Coverage</th>
                  <th className="num">Cover overhang</th>
                </tr>
              </thead>
              <tbody>
                {computation.layout.planes.map((plane) => (
                  <tr key={plane.ref}>
                    <td className="cell-strong">{plane.ref}</td>
                    <td className="num" data-label="Courses">{plane.courses}</td>
                    <td className="num" data-label="Segments">{plane.segmentsPerCourse}</td>
                    <td className="mono" data-label="Cut lengths">
                      {plane.segments.map((segment) => `${segment.lengthMm}`).join(' + ')} mm
                    </td>
                    <td className="num" data-label="Sheets">{plane.sheetCount}</td>
                    <td className="num" data-label="Coverage">{formatMm(plane.coveredWidthMm)}</td>
                    <td className="num" data-label="Cover overhang">{plane.overhangMm} mm</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="card-foot" style={{ margin: '14px -18px -18px' }}>
            <span className="small faint">
              Sheet length = (horizontal run + gutter overhang) × slope factor · transverse lap{' '}
              {profile?.lapTransverseMm ?? 0} mm · rules {computation.ruleVersion}
            </span>
            <button type="button" className="btn btn-secondary btn-sm" onClick={record}>
              Record calculation
            </button>
          </div>
        </Card>
      )}

      <Card
        title="Sheet length arithmetic"
        subtitle="Every figure the engine used, so the sheet length can be checked by hand"
      >
        <div className="table-wrap">
          <table className="data stack">
            <thead>
              <tr>
                <th>Plane</th>
                <th className="num">Run (ridge to fascia)</th>
                <th className="num">Gutter overhang</th>
                <th className="num">Run + overhang</th>
                <th className="num">Pitch</th>
                <th className="num">Slope factor</th>
                <th className="num">Sheet length</th>
              </tr>
            </thead>
            <tbody>
              {computation.layout.ok ? (
                computation.layout.planes.map((plane) => (
                  <tr key={`basis-${plane.ref}`}>
                    <td className="cell-strong">{plane.ref}</td>
                    <td className="num" data-label="Run">
                      {formatMm(plane.basis.runMm)}
                    </td>
                    <td className="num" data-label="Gutter overhang">
                      {formatMm(plane.basis.overhangMm)}
                    </td>
                    <td className="num" data-label="Run + overhang">
                      {formatMm(plane.basis.adjustedRunMm)}
                    </td>
                    <td className="num" data-label="Pitch">
                      {microToDeg(plane.basis.pitchMicrodeg).toFixed(1)}°
                    </td>
                    <td className="num mono" data-label="Slope factor">
                      {(plane.basis.slopeFactorMicro / 1_000_000).toFixed(4)}
                    </td>
                    <td className="num cell-strong" data-label="Sheet length">
                      {formatMm(plane.basis.targetLengthMm)}
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={7} className="small muted">
                    No sheet lengths until the layout can be computed.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="card-foot" style={{ margin: '14px -18px -18px' }}>
          <span className="small faint">
            The plane is stored up the slope, so the run is recovered with the cosine first and the factor is
            applied once. Applying it to the stored slope length as well would lengthen every sheet by the factor
            twice.
          </span>
        </div>
      </Card>

      <div className="grid grid-2">
        <Card title="Calculation snapshots" subtitle="Every run is recorded; nothing overwrites history">
          {snapshots.length === 0 ? (
            <div className="small muted">No snapshot recorded for this job yet.</div>
          ) : (
            <div className="table-wrap">
              <table className="data stack">
                <thead>
                  <tr>
                    <th>When</th>
                    <th className="num">Sheets</th>
                    <th>Authority</th>
                    <th className="mono">Fingerprint</th>
                  </tr>
                </thead>
                <tbody>
                  {snapshots.slice(0, 6).map((snapshot) => (
                    <tr key={snapshot.id}>
                      <td className="small" data-label="When">
                        {new Date(snapshot.createdAt).toLocaleString('en-AU', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}
                      </td>
                      <td className="num" data-label="Sheets">{snapshot.totalSheets}</td>
                      <td data-label="Authority">
                        <Badge tone={snapshot.isAuthoritative ? 'ok' : 'neutral'}>
                          {snapshot.isAuthoritative ? 'Server' : 'Draft'}
                        </Badge>
                      </td>
                      <td className="mono" data-label="Fingerprint">{snapshot.outputFingerprint.slice(0, 10)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card title="Rounding and rules" subtitle="How the numbers are produced">
          <dl className="kv">
            <dt>Units</dt>
            <dd>Integer millimetres</dd>
            <dt>Cover</dt>
            <dd>Effective cover width only</dd>
            <dt>Splitting</dt>
            <dd>Max length less transverse lap</dd>
            <dt>Waste</dt>
            <dd>Reported separately from lap</dd>
            <dt>Slope factor</dt>
            <dd>Height ÷ run, held to a millionth from the pitch</dd>
            <dt>Gutter overhang</dt>
            <dd>Added to the run, before the slope factor</dd>
            <dt>Flashing laps</dt>
            <dd>Per category; only the ridge carries a trade allowance</dd>
            <dt>Rules</dt>
            <dd>
              Sheet length {computation.ruleVersion} · flashing {FLASHING_RULE_VERSION}
            </dd>
          </dl>
          <hr className="divider" />
          {computation.layout.ok ? (
            <div className="notice notice-ok">
              <IconCheck />
              <div>Layout is internally consistent and reproducible from the recorded inputs.</div>
            </div>
          ) : (
            <div className="notice notice-warn">
              <IconAlert />
              <div>Layout is blocked by a missing rule.</div>
            </div>
          )}
        </Card>
      </div>

      {computation.bom.incomplete && (
        <Notice tone="warn" icon={<IconAlert />}>
          The bill of materials is incomplete because a rule or price is missing. Quantities that could not be derived
          have been left out rather than estimated.
        </Notice>
      )}

      <div className="small faint">
        Area check: {formatAreaM2(computation.areaMm2)} measured on the roof surface.
      </div>
    </div>
  );
}
