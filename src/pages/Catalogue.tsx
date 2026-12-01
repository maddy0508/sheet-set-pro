import { useMemo, useState } from 'react';
import { useStore } from '@/data/store';
import type { CatalogueProfile } from '@/data/types';
import { catalogueReferences, missingEvidence, missingSpecifications, orderGradeBlockers } from '@/domain/catalogue';
import { Badge, Card, EmptyState, Field, Modal, Notice, PageHead, SelectInput, Tabs, TextArea, TextInput, UnitInput } from '@/ui';
import { IconAlert, IconCheck, IconPlus } from '@/ui/icons';
import { ProfileCard } from './catalogue/ProfileCard';
import {
  ALL_MANUFACTURERS,
  catalogueCounts,
  describeSpecification,
  filterCatalogue,
  manufacturersOf,
  revisionHistory,
  type CatalogueFilter,
} from './catalogue/catalogueView';

function numOrNull(value: string): number | null {
  if (value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function blankProfile(): CatalogueProfile {
  return {
    id: `cat-${Date.now().toString(36)}`,
    manufacturer: '',
    name: '',
    category: '',
    material: '',
    thicknessMm: null,
    coating: '',
    weightKgPerM2: null,
    effectiveCoverMm: null,
    minPitchDeg: null,
    maxLengthMm: null,
    minLengthMm: null,
    lapLongitudinalMm: null,
    lapTransverseMm: null,
    sheetPriceCentsPerM: null,
    fixingPerSheet: null,
    flashingGirthMm: null,
    verificationState: 'PLACEHOLDER',
    priceBasis: 'ENTERED',
    sourceType: 'REAL',
    sourceNote: '',
    sourceDocument: '',
    sourceRevision: '',
    technicalNotes: '',
    verifiedAt: null,
    verifiedBy: '',
    revision: '1',
    effectiveFrom: new Date().toISOString().slice(0, 10),
    archivedAt: null,
  };
}

type EditorTab = 'specification' | 'evidence' | 'history' | 'usage';

export function CataloguePage() {
  const { state, actions } = useStore();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<CatalogueFilter>('all');
  const [manufacturer, setManufacturer] = useState(ALL_MANUFACTURERS);
  const [draft, setDraft] = useState<CatalogueProfile | null>(null);
  const [tab, setTab] = useState<EditorTab>('specification');
  const [verifier, setVerifier] = useState('');
  const [message, setMessage] = useState<{ tone: 'ok' | 'warn'; text: string } | null>(null);

  const counts = catalogueCounts(state.catalogue);
  const manufacturers = manufacturersOf(state.catalogue);
  const visible = useMemo(
    () => filterCatalogue(state.catalogue, { text: query, filter, manufacturer }),
    [state.catalogue, query, filter, manufacturer],
  );

  const references = draft ? catalogueReferences(draft.id, state) : null;
  const saved = draft ? state.catalogue.find((profile) => profile.id === draft.id) ?? null : null;
  const unsaved = draft !== null && saved !== null && JSON.stringify(saved) !== JSON.stringify(draft);

  const open = (profile: CatalogueProfile) => {
    setDraft({ ...profile });
    setVerifier(profile.verifiedBy);
    setTab('specification');
    setMessage(null);
  };

  const startNew = () => {
    setDraft(blankProfile());
    setVerifier('');
    setTab('specification');
    setMessage(null);
  };

  const save = () => {
    if (!draft) return;
    if (!draft.name.trim() || !draft.manufacturer.trim()) {
      setMessage({ tone: 'warn', text: 'A manufacturer and a product name are the minimum for a catalogue record.' });
      return;
    }
    if (draft.minLengthMm !== null && draft.maxLengthMm !== null && draft.minLengthMm > draft.maxLengthMm) {
      setMessage({
        tone: 'warn',
        text: 'The minimum sheet length cannot be longer than the maximum. Check both against the source document.',
      });
      return;
    }
    const result = actions.saveProfile(draft);
    if (!result.ok) {
      setMessage({ tone: 'warn', text: result.message ?? 'The record could not be saved.' });
      return;
    }
    const after = state.catalogue.find((profile) => profile.id === draft.id);
    setMessage({
      tone: 'ok',
      text:
        after && after.revision !== draft.revision
          ? `Saved as revision ${after.revision}. The previous specification is kept and the record needs verifying again.`
          : 'Saved.',
    });
    setDraft({ ...(after ?? draft) });
  };

  const verify = () => {
    if (!saved) {
      setMessage({ tone: 'warn', text: 'Save the specification before verifying it.' });
      return;
    }
    if (unsaved) {
      setMessage({ tone: 'warn', text: 'Save your changes first: verification applies to the stored specification.' });
      return;
    }
    const result = actions.verifyCatalogueProfile(saved.id, { verifiedBy: verifier });
    if (!result.ok) {
      setMessage({ tone: 'warn', text: result.message ?? 'The specification could not be verified.' });
      return;
    }
    setMessage({ tone: 'ok', text: 'Verified. Order-grade calculations can now use this revision.' });
    setDraft({ ...saved, verifiedBy: verifier });
  };

  const draftMissing = draft ? missingSpecifications(draft) : [];
  const draftMissingEvidence = draft ? missingEvidence({ ...draft, verifiedBy: verifier }) : [];
  const canVerify =
    draft !== null &&
    saved !== null &&
    !unsaved &&
    draftMissing.length === 0 &&
    draftMissingEvidence.length === 0 &&
    draft.sourceType !== 'SYNTHETIC' &&
    draft.archivedAt === null;

  const history = draft ? revisionHistory(state.catalogueRevisions, draft.id) : [];

  return (
    <>
      <PageHead
        eyebrow="Setup"
        title="Product catalogue"
        description="Product specifications drive every quantity and price the system produces. Values must come from the manufacturer or from a recorded owner statement — the application never supplies them."
        actions={
          <button type="button" className="btn btn-primary" onClick={startNew}>
            <IconPlus size={14} />
            New product
          </button>
        }
      />

      <div style={{ marginBottom: 16 }}>
        <Notice tone="warn" icon={<IconAlert />}>
          <strong>No manufacturer data is bundled with this build.</strong> Records labelled SYNTHETIC or TEST exist to
          exercise the workflow and can never stand in for a manufacturer specification. Order-grade output, supplier
          export and manufacturing release stay locked until a real specification is entered and verified.
        </Notice>
      </div>

      <Card
        title="Search and filter"
        subtitle={`${counts.all} records · ${counts.verified} verified · ${counts.partial} partial · ${counts.placeholder} placeholder · ${counts.archived} archived`}
      >
        <div className="form-row three">
          <Field label="Search" hint="Name, manufacturer, material, source document.">
            <TextInput value={query} placeholder="e.g. corrugated" onChange={(event) => setQuery(event.target.value)} />
          </Field>
          <Field label="Status">
            <SelectInput value={filter} onChange={(event) => setFilter(event.target.value as CatalogueFilter)}>
              <option value="all">All records</option>
              <option value="verified">Verified only</option>
              <option value="partial">Partial</option>
              <option value="placeholder">Placeholder</option>
              <option value="unusable">Anything not verified</option>
              <option value="archived">Archived</option>
            </SelectInput>
          </Field>
          <Field label="Manufacturer">
            <SelectInput value={manufacturer} onChange={(event) => setManufacturer(event.target.value)}>
              <option value={ALL_MANUFACTURERS}>All manufacturers</option>
              {manufacturers.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </SelectInput>
          </Field>
        </div>
      </Card>

      {visible.length === 0 ? (
        <EmptyState
          title="No records match"
          description="Clear the search or choose another status. Archived records are listed under their own filter."
        />
      ) : (
        <div className="grid" style={{ gap: 14, marginTop: 14 }}>
          {visible.map((profile) => {
            const usage = catalogueReferences(profile.id, state);
            return (
              <ProfileCard
                key={profile.id}
                profile={profile}
                jobsUsing={usage.jobs.length}
                calculationsUsing={usage.calculations.length}
                revisionCount={usage.revisions.length}
                actions={{
                  onOpen: () => open(profile),
                  onArchive: () => actions.setCatalogueArchived(profile.id, true),
                  onRestore: () => actions.setCatalogueArchived(profile.id, false),
                }}
              />
            );
          })}
        </div>
      )}

      <Modal
        open={draft !== null}
        title={draft ? draft.name || 'New product' : 'Product'}
        subtitle="Enter values exactly as supplied. Leave a field empty rather than guessing."
        onClose={() => setDraft(null)}
        wide
        footer={
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setDraft(null)}>
              Close
            </button>
            <button type="button" className="btn btn-primary" onClick={save}>
              Save specification
            </button>
          </>
        }
      >
        {draft && (
          <div className="grid" style={{ gap: 14 }}>
            {message && (
              <Notice
                tone={message.tone === 'ok' ? 'ok' : 'warn'}
                icon={message.tone === 'ok' ? <IconCheck /> : <IconAlert />}
              >
                {message.text}
              </Notice>
            )}

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              {draft.verificationState === 'VERIFIED' ? (
                <Badge tone="ok">Verified</Badge>
              ) : draft.verificationState === 'PARTIAL' ? (
                <Badge tone="warn">Partial</Badge>
              ) : (
                <Badge tone="neutral">Placeholder</Badge>
              )}
              {draft.archivedAt !== null && <Badge tone="neutral">Archived</Badge>}
              <Badge tone={draft.sourceType === 'REAL' ? 'info' : 'warn'}>{draft.sourceType} record</Badge>
              <span className="small faint">
                revision {draft.revision} · {history.length} earlier revision{history.length === 1 ? '' : 's'} kept
              </span>
              {unsaved && <Badge tone="warn">Unsaved changes</Badge>}
            </div>

            {orderGradeBlockers(draft).length > 0 && (
              <Notice tone="warn" icon={<IconAlert />}>
                <strong>Not usable for order grade.</strong>
                <ul style={{ margin: '6px 0 0 16px', padding: 0 }}>
                  {orderGradeBlockers(draft).map((blocker) => (
                    <li key={blocker}>{blocker}</li>
                  ))}
                </ul>
              </Notice>
            )}

            <Tabs
              items={[
                { id: 'specification', label: 'Specification' },
                { id: 'evidence', label: 'Evidence & verification' },
                { id: 'history', label: 'Revision history', count: history.length },
                {
                  id: 'usage',
                  label: 'Used by',
                  count: (references?.jobs.length ?? 0) + (references?.calculations.length ?? 0),
                },
              ]}
              active={tab}
              onChange={setTab}
            />

            {tab === 'specification' && (
              <div className="grid" style={{ gap: 14 }}>
                <div className="form-row">
                  <Field label="Manufacturer">
                    <TextInput
                      value={draft.manufacturer}
                      onChange={(event) => setDraft({ ...draft, manufacturer: event.target.value })}
                      placeholder="Exactly as it appears on the source document"
                    />
                  </Field>
                  <Field label="Product / profile name">
                    <TextInput
                      value={draft.name}
                      onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                    />
                  </Field>
                  <Field label="Product category" hint="As the manufacturer groups it, e.g. roofing sheet, flashing.">
                    <TextInput
                      value={draft.category}
                      onChange={(event) => setDraft({ ...draft, category: event.target.value })}
                    />
                  </Field>
                </div>
                <div className="form-row three">
                  <Field label="Material">
                    <TextInput
                      value={draft.material}
                      onChange={(event) => setDraft({ ...draft, material: event.target.value })}
                    />
                  </Field>
                  <Field label="Base metal thickness">
                    <UnitInput
                      unit="mm"
                      value={draft.thicknessMm ?? ''}
                      onChange={(event) => setDraft({ ...draft, thicknessMm: numOrNull(event.target.value) })}
                    />
                  </Field>
                  <Field label="Coating">
                    <TextInput
                      value={draft.coating}
                      onChange={(event) => setDraft({ ...draft, coating: event.target.value })}
                    />
                  </Field>
                </div>
                <div className="form-row three">
                  <Field label="Weight per square metre" hint="As published for the finished sheet.">
                    <UnitInput
                      unit="kg/m²"
                      value={draft.weightKgPerM2 ?? ''}
                      onChange={(event) => setDraft({ ...draft, weightKgPerM2: numOrNull(event.target.value) })}
                    />
                  </Field>
                  <Field label="Minimum sheet length">
                    <UnitInput
                      unit="mm"
                      value={draft.minLengthMm ?? ''}
                      onChange={(event) => setDraft({ ...draft, minLengthMm: numOrNull(event.target.value) })}
                    />
                  </Field>
                </div>
                <div className="form-row three">
                  <Field label="Effective cover width">
                    <UnitInput
                      unit="mm"
                      value={draft.effectiveCoverMm ?? ''}
                      onChange={(event) => setDraft({ ...draft, effectiveCoverMm: numOrNull(event.target.value) })}
                    />
                  </Field>
                  <Field label="Minimum pitch">
                    <UnitInput
                      unit="deg"
                      value={draft.minPitchDeg ?? ''}
                      onChange={(event) => setDraft({ ...draft, minPitchDeg: numOrNull(event.target.value) })}
                    />
                  </Field>
                  <Field label="Maximum sheet length">
                    <UnitInput
                      unit="mm"
                      value={draft.maxLengthMm ?? ''}
                      onChange={(event) => setDraft({ ...draft, maxLengthMm: numOrNull(event.target.value) })}
                    />
                  </Field>
                </div>
                <div className="form-row three">
                  <Field label="Longitudinal lap">
                    <UnitInput
                      unit="mm"
                      value={draft.lapLongitudinalMm ?? ''}
                      onChange={(event) => setDraft({ ...draft, lapLongitudinalMm: numOrNull(event.target.value) })}
                    />
                  </Field>
                  <Field label="Transverse lap">
                    <UnitInput
                      unit="mm"
                      value={draft.lapTransverseMm ?? ''}
                      onChange={(event) => setDraft({ ...draft, lapTransverseMm: numOrNull(event.target.value) })}
                    />
                  </Field>
                  <Field label="Fixings per sheet">
                    <UnitInput
                      unit="ea"
                      value={draft.fixingPerSheet ?? ''}
                      onChange={(event) => setDraft({ ...draft, fixingPerSheet: numOrNull(event.target.value) })}
                    />
                  </Field>
                </div>
                <div className="form-row three">
                  <Field label="Sheet rate" hint="Cents per lineal metre, as priced by the business.">
                    <UnitInput
                      unit="c/m"
                      value={draft.sheetPriceCentsPerM ?? ''}
                      onChange={(event) => setDraft({ ...draft, sheetPriceCentsPerM: numOrNull(event.target.value) })}
                    />
                  </Field>
                  <Field label="Flashing girth">
                    <UnitInput
                      unit="mm"
                      value={draft.flashingGirthMm ?? ''}
                      onChange={(event) => setDraft({ ...draft, flashingGirthMm: numOrNull(event.target.value) })}
                    />
                  </Field>
                  <Field label="Effective from">
                    <TextInput
                      type="date"
                      value={draft.effectiveFrom}
                      onChange={(event) => setDraft({ ...draft, effectiveFrom: event.target.value })}
                    />
                  </Field>
                </div>
                <div className="form-row three">
                  <Field label="Record type" hint="A synthetic record can never be verified.">
                    <SelectInput
                      value={draft.sourceType}
                      onChange={(event) =>
                        setDraft({ ...draft, sourceType: event.target.value as CatalogueProfile['sourceType'] })
                      }
                    >
                      <option value="REAL">Real manufacturer data</option>
                      <option value="TEST">Test record</option>
                      <option value="SYNTHETIC">Synthetic demonstration</option>
                    </SelectInput>
                  </Field>
                  <Field label="Price basis">
                    <SelectInput
                      value={draft.priceBasis}
                      onChange={(event) =>
                        setDraft({ ...draft, priceBasis: event.target.value as CatalogueProfile['priceBasis'] })
                      }
                    >
                      <option value="ENTERED">Entered by the business</option>
                      <option value="SYNTHETIC">Synthetic development pricing</option>
                    </SelectInput>
                  </Field>
                  <Field label="Revision" hint="Bumped automatically when a specification changes.">
                    <TextInput
                      value={draft.revision}
                      onChange={(event) => setDraft({ ...draft, revision: event.target.value })}
                    />
                  </Field>
                </div>
                <Field
                  label="Technical notes"
                  hint="Copied from the source document. Notes never replace a specification value."
                >
                  <TextArea
                    value={draft.technicalNotes}
                    onChange={(event) => setDraft({ ...draft, technicalNotes: event.target.value })}
                  />
                </Field>
                <Field label="Notes" hint="Anything the operator needs to know about this product.">
                  <TextArea
                    value={draft.sourceNote}
                    onChange={(event) => setDraft({ ...draft, sourceNote: event.target.value })}
                  />
                </Field>
              </div>
            )}

            {tab === 'evidence' && (
              <div className="grid" style={{ gap: 14 }}>
                <div className="form-row">
                  <Field label="Source document" hint="The manufacturer document the values were read from.">
                    <TextInput
                      value={draft.sourceDocument}
                      onChange={(event) => setDraft({ ...draft, sourceDocument: event.target.value })}
                      placeholder="e.g. Example Roofing installation manual"
                    />
                  </Field>
                  <Field label="Document revision" hint="The revision printed on that document.">
                    <TextInput
                      value={draft.sourceRevision}
                      onChange={(event) => setDraft({ ...draft, sourceRevision: event.target.value })}
                      placeholder="e.g. Rev 4, 2026-07"
                    />
                  </Field>
                </div>
                <div className="form-row">
                  <Field label="Checked by" hint="Recorded with the verification.">
                    <TextInput
                      value={verifier}
                      onChange={(event) => setVerifier(event.target.value)}
                      placeholder="Name of the person who checked it"
                    />
                  </Field>
                  <Field label="Verification">
                    <div className="small muted" style={{ paddingTop: 8 }}>
                      {saved?.verifiedAt
                        ? `Verified ${saved.verifiedAt.slice(0, 10)} by ${saved.verifiedBy}.`
                        : 'Not verified. Verification is a separate, explicit step.'}
                    </div>
                  </Field>
                </div>

                {draftMissing.length > 0 && (
                  <Notice tone="warn" icon={<IconAlert />}>
                    Cannot verify yet. Missing: {draftMissing.join(', ')}.
                  </Notice>
                )}
                {draftMissing.length === 0 && draftMissingEvidence.length > 0 && (
                  <Notice tone="warn" icon={<IconAlert />}>
                    Cannot verify yet. Evidence missing: {draftMissingEvidence.join(', ')}.
                  </Notice>
                )}
                {unsaved && (
                  <Notice tone="warn" icon={<IconAlert />}>
                    Save the specification before verifying it.
                  </Notice>
                )}

                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                  <button type="button" className="btn btn-primary" onClick={verify} disabled={!canVerify}>
                    Mark verified
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => saved && actions.revokeCatalogueVerification(saved.id)}
                    disabled={!saved?.verifiedAt}
                  >
                    Withdraw verification
                  </button>
                </div>
                <div className="small faint">
                  Verifying records the date, the person and the document. Editing any specification value afterwards
                  creates a new revision and withdraws the verification, because the checked numbers are no longer in the
                  record.
                </div>
              </div>
            )}

            {tab === 'history' && (
              <div className="grid" style={{ gap: 10 }}>
                <div className="small muted">
                  The current revision is {draft.revision}. Earlier revisions are kept exactly as they were, together
                  with any calculation that used them.
                </div>
                {history.length === 0 ? (
                  <EmptyState title="No earlier revisions" description="Nothing has replaced this specification yet." />
                ) : (
                  history.map((revision) => (
                    <div key={revision.id} className="row-line" style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                      <strong style={{ minWidth: 110 }}>{revision.label}</strong>
                      <span className="small muted">{revision.supersededOn}</span>
                      <span className="small faint">replaced by {revision.replacedBy}</span>
                      <span className="small">{describeSpecification(revision.spec)}</span>
                      <span className="small faint">
                        source: {revision.spec.sourceDocument || '—'} {revision.spec.sourceRevision}
                      </span>
                    </div>
                  ))
                )}
              </div>
            )}

            {tab === 'usage' && (
              <div className="grid" style={{ gap: 10 }}>
                <div className="small muted">Jobs and calculations that reference this product.</div>
                {(references?.jobs.length ?? 0) === 0 && (references?.calculations.length ?? 0) === 0 ? (
                  <EmptyState
                    title="Nothing uses this product yet"
                    description="Choose it on a job to price work against it. Archived products cannot be chosen for new jobs."
                  />
                ) : (
                  <>
                    {references!.jobs.map((job) => (
                      <div key={job.id} className="row-line">
                        <strong>{job.jobNumber}</strong> <span className="muted">{job.title}</span>
                      </div>
                    ))}
                    {references!.calculations.map((calculation) => (
                      <div key={calculation.id} className="row-line small">
                        Calculation of {calculation.createdAt.slice(0, 10)} against revision{' '}
                        {calculation.catalogueRevision ?? '—'}
                      </div>
                    ))}
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </Modal>
    </>
  );
}
