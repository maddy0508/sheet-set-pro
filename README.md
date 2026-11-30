# Sheet Set Pro

Roofing measurement, sheet layout, material calculation and quoting for **Mitchell's Metal Roofing**
(Bendigo, Victoria).

This build is the application itself: customer and job management, roof capture, geometry checks,
deterministic sheet layout, bill of materials, estimates, quotes, invoices and payment records.

## Running it

```bash
npm install
npm run dev        # local development
npm run build      # production build
npm test           # engine test suite
npm run test:db    # schema, RLS and history rules against a local PostgreSQL
npm run test:api   # persistence layer against a local PostgREST + PostgreSQL stack
npm run typecheck
```

## What works today

| Area | State |
|---|---|
| Dashboard | Active jobs, quoted pipeline, unpaid invoices, attention list, activity |
| Customers | Create, edit, remove, search |
| Jobs | Create, filter, job workspace with eight working tabs |
| Roof capture | Drag to draw planes on a plan view, or enter dimensions; pitch per plane |
| Measurement | Evidence records, measurements, supersede-not-overwrite, grade gates |
| Validation | Blocking and warning checks incl. overlap, pitch range, minimum pitch |
| Operator approval | Recorded against a fingerprint of the roof geometry; any later geometry change makes it stale |
| Sheet layout | Courses from effective cover width, splitting against maximum length |
| Materials | BOM grouped by cut length, flashing runs, fastener rule, CSV export when qualified |
| Commercial | Estimate revisions with margin, quote issue and preview, acceptance, PDF download |
| Documents | Quote and invoice PDFs with the business block, GST treatment, provenance notes and a content fingerprint |
| Billing | Invoice draft/issue/void, payments with idempotency, allocation, balances |
| Activity | Append-only event trail per job |
| Backup and restore | Whole-workspace file with a checksum, verified before it is restored; a refused or failed restore changes nothing |

## Design decisions worth knowing

- **Deterministic arithmetic.** Dimensions are integer millimetres, money is integer cents.
  Rounding happens only at declared boundaries (`mulDivRound`, half away from zero). No
  trigonometry and no floating-point division on the manufacturing path.
- **No invented specifications.** The bundled product catalogue is explicitly synthetic. Order-grade
  output, supplier export and manufacturing release stay locked until the business enters and
  verifies real manufacturer data.
- **Nothing is overwritten.** Issued quotes and invoices are immutable; corrections create new
  revisions; superseded measurements are retained.
- **Provenance is mandatory.** A measurement without an evidence record cannot be order grade, and
  AI-assisted evidence can never be.
- **Approval covers a revision, not a job.** Operator approval carries the fingerprint of the roof
  geometry it was given for. Editing a plane afterwards leaves the approval visibly stale until the
  operator reviews and approves the new revision, and no quote or supplier order can be released
  against a stale revision. Issued quotes carry the same fingerprint, so a quote whose priced revision
  no longer matches the roof cannot be accepted, drafted into an invoice, or issued. Invoices copy
  the quote's fingerprint when drafted and are refused at issue if the roof has changed since, so a
  stale invoice cannot be sent. A stale draft is superseded rather than edited: the operator drafts
  a replacement from the current quote, and the old draft stays on record pointing at its
  replacement. The dashboard attention list flags any issued or accepted quote that
  needs re-pricing, with a link straight to the job's commercial tab. Re-pricing there carries the
  quote's line order and quoted unit rates onto the current geometry as a new estimate revision,
  leaving the original quote on record.
- **Failures are explicit.** Missing rules produce named codes and excluded lines, never zeros.

## Storage

Records live in **Supabase Postgres** when `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY`
are present at build time. Without them the application falls back to a device-only workspace in
`localStorage`, which is useful for development and for offline demos but is not shared or backed up.

The shared workspace is single-business, not multi-tenant: every table carries the business id, and
row level security limits reads and writes to members of that business. Anonymous requests are
refused. See `supabase/README.md` for the schema, the migrations, first-run setup and the tests.

Writes go through the same typed actions as before. The store applies a change optimistically, then
persists the difference between the previous and the new state as **one transaction**: the whole
change set — business settings, upserts and deletes — travels in a single call to the
`save_workspace` database function, so a refusal anywhere leaves the database exactly as it was. A
rejected write restores the previous state and reports the failure, and the database is re-read so
the screen always matches what was actually stored.

## Storage (local mode)

Without Supabase configuration the build persists to the browser's local storage on the device. It
is a working development workspace: data is not shared between devices and is not backed up.

## Layout

```
src/domain/   pure TypeScript engines: numerics, geometry, validation, layout, material, pricing
src/data/     types, seed data, store, row mapping and Supabase repository
src/auth/     sign-in, workspace claim and session gate
src/lib/      job-level composition of the engines
src/ui/       design system primitives and icons
src/layout/   application shell
src/pages/    screens, including the job workspace and its tabs
src/styles/   design tokens and component styles
```

## Brand

The interface uses the supplied Sheet Set Pro identity: charcoal and steel body, slate blue panels,
cyan accent. No other palette is substituted.

## Backup and restore

Settings offers one file that holds the whole workspace: customers, jobs, roof planes,
flashings, evidence, measurements, calculations, estimates, quotes, invoices, payments,
allocations, catalogue profiles and the activity log. Records keep their ids, so the
references between them survive the round trip.

The file carries a format name, a version, a count for every collection and an FNV-1a
checksum over the payload. A file is read in full before anything is restored, and it is
refused — with the reason — if the format is not this application's, the version is newer
than the build, a collection is missing, an id is duplicated, a record points at something
that is not in the file or on another job, a count is missing or does not match, or the
checksum does not match. A backup written by an older build that carries records this build
no longer stores is refused rather than trimmed.

The checksum is an accidental-corruption check: it catches a file truncated in transit, mangled
by a sync client or edited by mistake. It is not a signature and proves nothing about where
the file came from. Anyone who deliberately edits a backup can recompute the checksum and it
will match again. It is also unrelated to the geometry fingerprint and the operator approval
record, which identify a roof and say what was approved rather than whether a file survived
the trip.

Restoring replaces the workspace through the same single write path as any other change, so
it is one transaction: if the write fails, the workspace is put back exactly as it was, and the
panel reports the failure rather than success.

In a shared workspace a restore is allowed only where there is nothing to lose. The database
keeps issued documents, payments, measurement evidence and the activity log permanently, so a
restore that replaced any of them would be refused halfway through. Catalogue profiles are
configuration and are replaced. A restore is refused while the workspace is still loading,
because until it has loaded there is no way to know what it holds.

The activity log holds the newest 500 events, as it does everywhere in the application, so a
restore of a full log keeps the newest 500 — including the record of the restore itself.

## Not in scope

Payroll, rostering, crew management, customer portal, multi-tenant SaaS, general ledger, bank
reconciliation, BAS lodgement, structural engineering, and machine/manufacturing integration.
Aerial imagery, AI recognition, LiDAR and AR are deferred until licensing and hardware access exist.
