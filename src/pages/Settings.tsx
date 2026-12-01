import { useState } from 'react';
import type { AppState } from '@/data/types';
import { useStore } from '@/data/store';
import { formatCents } from '@/domain/units';
import { Badge, Card, Field, Notice, PageHead, SelectInput, TextInput, UnitInput } from '@/ui';
import { IconAlert, IconCheck, IconDoc } from '@/ui/icons';
import { backupJson, createBackup, readBackup, restoreBlocker, summariseBackup, type WorkspaceBackup } from '@/lib/backup';
import { logoDataUrlFromFile } from '@/lib/logo';

export function SettingsPage() {
  const { state, actions, sync } = useStore();
  const company = state.company;
  const [draft, setDraft] = useState({
    displayName: company.displayName,
    legalName: company.legalName ?? '',
    abn: company.abn ?? '',
    address: company.address ?? '',
    email: company.email ?? '',
    phone: company.phone ?? '',
    website: company.website ?? '',
    logoDataUrl: company.logoDataUrl ?? null,
    gstRegistered: company.gstRegistered === null ? 'unknown' : company.gstRegistered ? 'yes' : 'no',
    gstRateBp: String(company.gstRateBp),
    gstRateConfirmed: company.gstRateConfirmed,
    labourRate: String(company.labourRateCentsPerM2),
    labourCost: company.labourCostCentsPerM2 === null ? '' : String(company.labourCostCentsPerM2),
    defaultMarginBp: String(company.defaultMarginBp),
  });
  const [logoError, setLogoError] = useState<string | null>(null);

  const save = () => {
    actions.updateCompany({
      displayName: draft.displayName.trim() || company.displayName,
      legalName: draft.legalName.trim() || null,
      abn: draft.abn.trim() || null,
      address: draft.address.trim() || null,
      email: draft.email.trim() || null,
      phone: draft.phone.trim() || null,
      website: draft.website.trim() || null,
      logoDataUrl: draft.logoDataUrl,
      gstRegistered: draft.gstRegistered === 'unknown' ? null : draft.gstRegistered === 'yes',
      gstRateBp: Number(draft.gstRateBp) || 0,
      gstRateConfirmed: draft.gstRateConfirmed,
      labourRateCentsPerM2: Number(draft.labourRate) || 0,
      labourCostCentsPerM2: draft.labourCost.trim() === '' ? null : Number(draft.labourCost) || 0,
      defaultMarginBp: Number(draft.defaultMarginBp) || 0,
    });
  };

  const unconfirmed = [
    company.legalName === null ? 'legal name' : null,
    company.abn === null ? 'ABN' : null,
    company.gstRegistered === null ? 'GST registration' : null,
    !company.gstRateConfirmed ? 'GST rate' : null,
    company.address === null ? 'business address' : null,
  ].filter(Boolean) as string[];

  return (
    <>
      <PageHead
        eyebrow="Setup"
        title="Settings"
        description="Business identity and commercial defaults. Anything the business has not confirmed stays visibly unconfirmed everywhere it appears."
      />

      {unconfirmed.length > 0 && (
        <div style={{ marginBottom: 16 }}>
          <Notice tone="warn" icon={<IconAlert />}>
            <strong>Unconfirmed business details: {unconfirmed.join(', ')}.</strong> These are placeholders, not facts.
            Tax documents will not use &ldquo;tax invoice&rdquo; wording until GST registration and the rate are confirmed.
          </Notice>
        </div>
      )}

      <div className="grid grid-sidebar">
        <div className="grid" style={{ gap: 16 }}>
          <Card
            title="Business identity"
            subtitle="Entered by the owner. The application never infers these values."
            action={
              <button type="button" className="btn btn-primary btn-sm" onClick={save}>
                Save changes
              </button>
            }
          >
            <div className="grid" style={{ gap: 14 }}>
              <div className="form-row">
                <Field label="Trading name">
                  <TextInput value={draft.displayName} onChange={(e) => setDraft({ ...draft, displayName: e.target.value })} />
                </Field>
                <Field label="Legal name" hint={company.legalName === null ? 'Not confirmed' : undefined}>
                  <TextInput
                    value={draft.legalName}
                    onChange={(e) => setDraft({ ...draft, legalName: e.target.value })}
                    placeholder="Not confirmed"
                  />
                </Field>
              </div>
              <div className="form-row">
                <Field label="ABN" hint={company.abn === null ? 'Not confirmed' : undefined}>
                  <TextInput value={draft.abn} onChange={(e) => setDraft({ ...draft, abn: e.target.value })} placeholder="Not confirmed" />
                </Field>
                <Field label="Business address">
                  <TextInput
                    value={draft.address}
                    onChange={(e) => setDraft({ ...draft, address: e.target.value })}
                    placeholder="Not confirmed"
                  />
                </Field>
              </div>
              <div className="form-row">
                <Field label="Email">
                  <TextInput value={draft.email} onChange={(e) => setDraft({ ...draft, email: e.target.value })} />
                </Field>
                <Field label="Phone">
                  <TextInput value={draft.phone} onChange={(e) => setDraft({ ...draft, phone: e.target.value })} />
                </Field>
                <Field label="Website" hint="Printed under the contact line on quotes and invoices.">
                  <TextInput
                    value={draft.website}
                    onChange={(e) => setDraft({ ...draft, website: e.target.value })}
                    placeholder="Not recorded"
                  />
                </Field>
              </div>
              <Field
                label="Business logo"
                hint="Shown on quotes, invoices and their PDFs. Images are scaled to 512 px and stored with the workspace."
              >
                <div className="grid" style={{ gap: 8 }}>
                  {draft.logoDataUrl ? (
                    <img
                      src={draft.logoDataUrl}
                      alt="Business logo preview"
                      style={{ maxWidth: 220, maxHeight: 120, objectFit: 'contain', background: '#fff', borderRadius: 8, padding: 6 }}
                    />
                  ) : (
                    <span className="small faint">No logo set. Documents use the logo bundled with the application.</span>
                  )}
                  <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                    <label className="btn btn-ghost btn-sm" style={{ cursor: 'pointer' }}>
                      {draft.logoDataUrl ? 'Replace logo' : 'Upload logo'}
                      <input
                        type="file"
                        accept="image/png,image/jpeg"
                        style={{ display: 'none' }}
                        onChange={async (event) => {
                          const file = event.target.files?.[0];
                          event.target.value = '';
                          if (!file) return;
                          try {
                            setDraft((current) => ({ ...current, logoDataUrl: null }));
                            const dataUrl = await logoDataUrlFromFile(file);
                            setDraft((current) => ({ ...current, logoDataUrl: dataUrl }));
                            setLogoError(null);
                          } catch (error) {
                            setLogoError(error instanceof Error ? error.message : 'That logo could not be read.');
                          }
                        }}
                      />
                    </label>
                    {draft.logoDataUrl && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setDraft({ ...draft, logoDataUrl: null })}
                      >
                        Remove logo
                      </button>
                    )}
                  </div>
                  {logoError && <span className="small" style={{ color: 'var(--danger)' }}>{logoError}</span>}
                </div>
              </Field>
            </div>
          </Card>

          <Card title="Tax" subtitle="GST treatment is a business fact, not a default.">
            <div className="grid" style={{ gap: 14 }}>
              <div className="form-row">
                <Field label="GST registration">
                  <SelectInput
                    value={draft.gstRegistered}
                    onChange={(e) => setDraft({ ...draft, gstRegistered: e.target.value })}
                  >
                    <option value="unknown">Not confirmed</option>
                    <option value="yes">Registered for GST</option>
                    <option value="no">Not registered for GST</option>
                  </SelectInput>
                </Field>
                <Field label="GST rate" hint="Basis points: 1000 = 10.00%">
                  <UnitInput unit="bp" value={draft.gstRateBp} onChange={(e) => setDraft({ ...draft, gstRateBp: e.target.value })} />
                </Field>
              </div>
              <label style={{ display: 'flex', gap: 9, alignItems: 'flex-start', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={draft.gstRateConfirmed}
                  onChange={(e) => setDraft({ ...draft, gstRateConfirmed: e.target.checked })}
                  style={{ width: 15, height: 15, marginTop: 2 }}
                />
                <span className="small">
                  I confirm the GST rate is correct for this business.
                  <span className="faint"> Until ticked, documents show &ldquo;GST rate not confirmed&rdquo;.</span>
                </span>
              </label>
              <div className="small faint">
                Invoices store the GST setting that applied when they were issued, so a later change never rewrites history.
                BAS preparation and ATO lodgement are out of scope.
              </div>
            </div>
          </Card>

          <Card title="Commercial defaults" subtitle="Used to seed estimates. Every revision records what it used.">
            <div className="form-row">
              <Field label="Labour rate" hint="Cents per square metre.">
                <UnitInput unit="c/m²" value={draft.labourRate} onChange={(e) => setDraft({ ...draft, labourRate: e.target.value })} />
              </Field>
              <Field label="Labour cost" hint="Internal cost per m². Leave blank if unknown.">
                <UnitInput unit="c/m²" value={draft.labourCost} onChange={(e) => setDraft({ ...draft, labourCost: e.target.value })} />
              </Field>
              <Field label="Default margin" hint="Basis points: 2500 = 25%">
                <UnitInput
                  unit="bp"
                  value={draft.defaultMarginBp}
                  onChange={(e) => setDraft({ ...draft, defaultMarginBp: e.target.value })}
                />
              </Field>
            </div>
            <div className="small faint" style={{ marginTop: 10 }}>
              Charged: {formatCents(company.labourRateCentsPerM2)}/m² · margin {(company.defaultMarginBp / 100).toFixed(2)}%
              <br />
              {company.labourCostCentsPerM2 === null
                ? 'Labour cost is not recorded, so job profit is reported as unknown.'
                : `Cost: ${formatCents(company.labourCostCentsPerM2)}/m².`}
            </div>
          </Card>
        </div>

        <div className="grid" style={{ gap: 16 }}>
          <Card title="Storage" subtitle="Where this workspace lives">
            <div className="small muted" style={{ lineHeight: 1.6 }}>
              {sync.mode === 'remote'
                ? 'Records are stored in this workspace’s Supabase Postgres database and reachable from any signed-in device. Access is limited to workspace members by row level security; anonymous requests are refused.'
                : 'This build keeps records in this browser only. It is a development workspace, not a shared database: data is not visible to another device and is not backed up.'}
            </div>
            <hr className="divider" />
            <dl className="kv">
              <dt>Records</dt>
              <dd>
                {state.jobs.length} job{state.jobs.length === 1 ? '' : 's'} · {state.customers.length} customer
                {state.customers.length === 1 ? '' : 's'}
              </dd>
              <dt>Snapshots</dt>
              <dd>{state.snapshots.length} calculations</dd>
              <dt>Activity</dt>
              <dd>{state.activity.length} events</dd>
            </dl>
          </Card>

          <Card title="Data provenance">
            <div className="grid" style={{ gap: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="small muted">Synthetic products</span>
                <Badge tone="warn">{state.catalogue.filter((p) => p.priceBasis === 'SYNTHETIC').length}</Badge>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="small muted">Verified products</span>
                <Badge tone={state.catalogue.some((p) => p.verificationState === 'VERIFIED') ? 'ok' : 'neutral'}>
                  {state.catalogue.filter((p) => p.verificationState === 'VERIFIED').length}
                </Badge>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="small muted">Synthetic jobs</span>
                <Badge tone="warn">{state.jobs.filter((j) => j.sourceType !== 'REAL').length}</Badge>
              </div>
            </div>
          </Card>

          <Card title="Backup and restore" subtitle="A complete copy of this workspace, in one file">
            <BackupPanel
              state={state}
              mode={sync.mode}
              loading={sync.status === 'loading'}
              onRestore={actions.restoreWorkspace}
            />
          </Card>

          <Card title="Reset workspace" subtitle="Irreversible">
            <div className="small muted" style={{ marginBottom: 12, lineHeight: 1.6 }}>
              Clears every record in this browser and restores the starting state. Use it before handing the device to
              someone else, or to clear demonstration data.
            </div>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              onClick={() => {
                if (confirm('Reset the workspace? All records in this browser will be removed.')) {
                  actions.resetWorkspace();
                }
              }}
            >
              Reset all data
            </button>
          </Card>
        </div>
      </div>
    </>
  );
}

function BackupPanel({
  state,
  mode,
  loading,
  onRestore,
}: {
  state: AppState;
  mode: 'local' | 'remote';
  loading: boolean;
  onRestore: (backup: WorkspaceBackup) => Promise<{ ok: boolean; message?: string }>;
}) {
  const [pending, setPending] = useState<WorkspaceBackup | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [problems, setProblems] = useState<string[]>([]);
  const [outcome, setOutcome] = useState('');
  const [restoring, setRestoring] = useState(false);

  const download = () => {
    const backup = createBackup(state);
    const blob = new Blob([backupJson(backup)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `sheet-set-pro-backup-${backup.exportedAt.slice(0, 10)}.json`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
    setOutcome(`Backup written: ${summariseBackup(backup) || 'an empty workspace'}.`);
  };

  const choose = async (file: File | null) => {
    setPending(null);
    setProblems([]);
    setWarnings([]);
    setOutcome('');
    if (!file) return;
    let text: string;
    try {
      text = await file.text();
    } catch {
      setProblems(['The file could not be read. It may have been moved or deleted since it was chosen.']);
      return;
    }
    const result = readBackup(text);
    if (!result.ok) {
      setProblems(result.problems);
      return;
    }
    setPending(result.backup);
    setWarnings(result.warnings);
  };

  const restore = async () => {
    if (!pending || restoring) return;
    setRestoring(true);
    setProblems([]);
    setOutcome('');
    try {
      const result = await onRestore(pending);
      if (!result.ok) {
        setProblems([result.message ?? 'The restore was refused.']);
        return;
      }
      setPending(null);
      setWarnings([]);
      setOutcome('Workspace restored from the backup.');
    } finally {
      setRestoring(false);
    }
  };

  const blocker = restoreBlocker(state, mode);

  return (
    <div className="grid" style={{ gap: 12 }}>
      <div className="small muted" style={{ lineHeight: 1.6 }}>
        The backup holds every record exactly as stored: customers, jobs, roof geometry, measurements and their
        evidence, calculations, quotes, invoices, payments and the activity log. A file is checked before it is
        restored, and a restore that fails leaves this workspace untouched.
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button type="button" className="btn btn-secondary btn-sm" onClick={download}>
          <IconDoc size={14} />
          Download backup
        </button>
        <label className="btn btn-secondary btn-sm" style={{ cursor: 'pointer' }}>
          Choose backup file
          <input
            type="file"
            accept="application/json,.json"
            style={{ display: 'none' }}
            onChange={(event) => void choose(event.target.files?.[0] ?? null)}
          />
        </label>
      </div>

      {problems.length > 0 && (
        <Notice tone="danger" icon={<IconAlert />}>
          <strong>This file cannot be restored.</strong>
          <ul style={{ margin: '6px 0 0 16px' }}>
            {problems.slice(0, 8).map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        </Notice>
      )}

      {pending && (
        <Notice tone="warn" icon={<IconAlert />}>
          <strong>{summariseBackup(pending) || 'An empty workspace'}.</strong> Written{' '}
          {pending.exportedAt.slice(0, 10)}.
          {warnings.map((warning) => (
            <div key={warning} className="small" style={{ marginTop: 6 }}>
              {warning}
            </div>
          ))}
          {blocker ? (
            <div className="small" style={{ marginTop: 8 }}>
              {blocker}
            </div>
          ) : (
            <div style={{ marginTop: 8 }}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void restore()}
                disabled={restoring || loading}
              >
                {restoring ? 'Restoring…' : loading ? 'Waiting for the workspace to load…' : 'Replace this workspace with the backup'}
              </button>
              {restoring && (
                <span className="small muted" style={{ marginLeft: 8 }}>
                  Writing the workspace. This stays open until the save is confirmed.
                </span>
              )}
            </div>
          )}
        </Notice>
      )}

      {outcome && (
        <Notice tone="ok" icon={<IconCheck />}>
          {outcome}
        </Notice>
      )}
    </div>
  );
}
