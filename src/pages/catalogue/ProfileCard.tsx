import type { CatalogueProfile } from '@/data/types';
import { formatCents } from '@/domain/units';
import { missingSpecifications, orderGradeBlockers } from '@/domain/catalogue';
import { Badge, Card, SourceBadge } from '@/ui';
import { IconAlert, IconCheck } from '@/ui/icons';

export type ProfileCardActions = {
  onOpen: () => void;
  onArchive: () => void;
  onRestore: () => void;
};

export function ProfileCard({
  profile,
  jobsUsing,
  calculationsUsing,
  revisionCount,
  actions,
}: {
  profile: CatalogueProfile;
  jobsUsing: number;
  calculationsUsing: number;
  revisionCount: number;
  actions: ProfileCardActions;
}) {
  const blockers = orderGradeBlockers(profile);
  const missing = missingSpecifications(profile);
  const value = (input: number | null, unit: string) =>
    input === null ? <span className="faint">Not set</span> : `${input}${unit}`;

  return (
    <Card
      title={
        <span style={{ display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap' }}>
          {profile.name}
          {profile.verificationState === 'VERIFIED' ? (
            <Badge tone="ok">Verified</Badge>
          ) : profile.verificationState === 'PARTIAL' ? (
            <Badge tone="warn">Partial</Badge>
          ) : (
            <Badge tone="neutral">Placeholder</Badge>
          )}
          {profile.archivedAt !== null && <Badge tone="neutral">Archived</Badge>}
          <SourceBadge source={profile.sourceType} />
        </span>
      }
      subtitle={[
        profile.manufacturer,
        profile.category || null,
        `revision ${profile.revision}`,
        `effective ${profile.effectiveFrom}`,
      ]
        .filter(Boolean)
        .join(' · ')}
      action={
        <span style={{ display: 'flex', gap: 8 }}>
          <button type="button" className="btn btn-secondary btn-sm" onClick={actions.onOpen}>
            Open
          </button>
          {profile.archivedAt === null ? (
            <button type="button" className="btn btn-ghost btn-sm" onClick={actions.onArchive}>
              Archive
            </button>
          ) : (
            <button type="button" className="btn btn-secondary btn-sm" onClick={actions.onRestore}>
              Restore
            </button>
          )}
        </span>
      }
    >
      <div className="grid grid-4" style={{ gap: 14 }}>
        <div>
          <div className="stat-label">Effective cover</div>
          <div className="nums" style={{ fontSize: 16, marginTop: 4 }}>{value(profile.effectiveCoverMm, ' mm')}</div>
        </div>
        <div>
          <div className="stat-label">Minimum pitch</div>
          <div className="nums" style={{ fontSize: 16, marginTop: 4 }}>{value(profile.minPitchDeg, '°')}</div>
        </div>
        <div>
          <div className="stat-label">Max sheet length</div>
          <div className="nums" style={{ fontSize: 16, marginTop: 4 }}>{value(profile.maxLengthMm, ' mm')}</div>
        </div>
        <div>
          <div className="stat-label">Sheet rate</div>
          <div className="nums" style={{ fontSize: 16, marginTop: 4 }}>
            {profile.sheetPriceCentsPerM === null ? (
              <span className="faint">Not set</span>
            ) : (
              `${formatCents(profile.sheetPriceCentsPerM)}/m`
            )}
          </div>
        </div>
      </div>

      <hr className="divider" />

      <div className="small muted" style={{ display: 'flex', gap: 18, flexWrap: 'wrap' }}>
        <span>Material: {profile.material || '—'}</span>
        <span>Thickness: {profile.thicknessMm === null ? '—' : `${profile.thicknessMm} mm`}</span>
        <span>Coating: {profile.coating || '—'}</span>
        <span data-testid="profile-weight">
          Weight: {profile.weightKgPerM2 === null ? '—' : `${profile.weightKgPerM2} kg/m²`}
        </span>
        <span data-testid="profile-min-length">
          Min length: {profile.minLengthMm === null ? '—' : `${profile.minLengthMm} mm`}
        </span>
        <span>Fixings: {profile.fixingPerSheet === null ? '—' : `${profile.fixingPerSheet} per sheet`}</span>
        <span>Flashing girth: {profile.flashingGirthMm === null ? '—' : `${profile.flashingGirthMm} mm`}</span>
      </div>

      <hr className="divider" />

      <div className="small muted" style={{ display: 'flex', gap: 18, flexWrap: 'wrap' }}>
        <span data-testid="references-jobs">{jobsUsing} job{jobsUsing === 1 ? '' : 's'} use this product</span>
        <span data-testid="references-calculations">{calculationsUsing} calculation{calculationsUsing === 1 ? '' : 's'}</span>
        <span>{revisionCount} earlier revision{revisionCount === 1 ? '' : 's'} kept</span>
      </div>

      {blockers.length === 0 ? (
        <div className="notice notice-ok" style={{ marginTop: 12 }} data-testid="order-grade-ok">
          <IconCheck />
          <div>
            Order grade available. Verified against {profile.sourceDocument || '——'} {profile.sourceRevision} by{' '}
            {profile.verifiedBy || '——'} on {(profile.verifiedAt ?? '').slice(0, 10)}.
          </div>
        </div>
      ) : (
        <div className="notice notice-warn" style={{ marginTop: 12 }} data-testid="order-grade-blocked">
          <IconAlert />
          <div>
            <strong>Not usable for order grade.</strong>
            <ul style={{ margin: '6px 0 0 16px', padding: 0 }}>
              {blockers.map((blocker) => (
                <li key={blocker}>{blocker}</li>
              ))}
            </ul>
            {missing.length > 0 && (
              <div className="small faint" style={{ marginTop: 6 }}>
                Enter the values exactly as the manufacturer supplies them; leave a field empty rather than guessing.
              </div>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}
