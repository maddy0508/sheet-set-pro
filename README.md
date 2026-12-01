# Sheet Set Pro

Roofing measurement, sheet layout, material calculation and quoting.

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

## Mobile builds

The web build is packaged for Android and iOS with Capacitor. The native projects in `android/` and
`ios/` are generated and kept in the repository; `cap sync` copies the current web build into them.

```bash
npm run build:native   # web build with relative asset paths for the native shell
npm run cap:sync       # build and copy into both native projects
npm run android        # open the Android project in Android Studio
npm run ios            # open the iOS project in Xcode
```

Inside the native shell the router switches to hash routes, because a packaged app has no server to
rewrite a path back to `index.html`. The shell also pads itself for the notch and home bar with
`safe-area-inset`.

To compile the Android debug build:

```bash
npm run cap:sync
cd android && ./gradlew assembleDebug    # app/build/outputs/apk/debug/app-debug.apk
```

It needs a JDK 21 and an Android SDK with platform 36; `android/local.properties` points Gradle at
the SDK and is not committed. The debug APK builds cleanly (4.9 MB, `au.com.mitchellsmetalroofing.sheetsetpro`,
label "Sheet Set Pro", `INTERNET` permission, web assets and service worker bundled).

Status: the projects are generated, configured and synced, and both build modes are verified. The
app has not been built, installed or run on an Android device, an iOS device or a simulator from this
environment — neither an Android SDK nor Xcode is present here — so on-device behaviour is
unverified.

## What works today

| Area | State |
|---|---|
| Dashboard | Active jobs, quoted pipeline, unpaid invoices, attention list, activity |
| Customers | Create, edit, remove, search |
| Jobs | Create, filter, job workspace with eleven working tabs |
| Roof outline | Trace the outline, divide it into planes (skillion, gable, hip), correct corners and edges, save and accept revisions |
| Roof capture | Drag to draw planes on a plan view, or enter dimensions; pitch per plane |
| Measurement | Evidence records, measurements, supersede-not-overwrite, grade gates |
| Validation | Blocking and warning checks incl. overlap, pitch range, minimum pitch |
| Operator approval | Recorded against a fingerprint of the roof geometry; any later geometry change makes it stale |
| Sheet layout | Courses from effective cover width, splitting against maximum length |
| Product catalogue | Specifications with source evidence, verification, revisions, retrieval by state and the jobs and calculations that use them |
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

### Working offline

The signed-in device keeps a copy of the workspace, so the application opens without a connection
and shows the records it last saw rather than an empty screen.

- A change made without a connection — or while the database cannot be reached — is applied on the
  device and queued. The header shows `Offline · N queued` and how many changes are waiting.
- Queued changes are replayed oldest first as soon as the connection returns, on the browser's
  `online` event, on a retry button, and on a 15-second timer while anything is waiting. Each queued
  entry is the same diff the online path sends, so order and content are unchanged.
- A **transport failure** (no connection, timeout, proxy outage) keeps the change and retries it. A
  **database refusal** (constraint, permission, immutability rule) drops that one change, reports it,
  and continues with the rest — retrying it unchanged could never succeed.
- Signing out deletes the device copy and any queued changes, after confirming if anything is
  unsent. Customer records are not left readable on a signed-out device.

This is offline operation on one device against the shared database; it is not multi-device
conflict resolution. Two devices changing the same record while both are offline resolve
last-write-wins when the second one replays.

### Installing it on a phone or tablet

The production build carries a web app manifest, icons and a service worker (`public/sw.js`), so a
browser offers to install Sheet Set Pro to the home screen and the installed app opens with no
network at all, not just with cached data.

- Navigation is **network first** — a new deployment replaces the cached `index.html` immediately,
  and a proxy error page is never treated as the application.
- Hashed bundles are **cache first**, because their names change with their content.
- Cross-origin requests (the database) are never cached; the queue decides what happens when they
  fail.
- The worker is registered in production builds only, so it cannot serve stale modules while
  editing.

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
LiDAR and AR capture are deferred until hardware access exists; aerial imagery and AI recognition run
locally (see below) and stay estimate grade until licensing and hardware allow more.

## Product catalogue and verification

Every quantity and price the application produces is derived from a product specification, so the
catalogue is where the business's own data enters the system. Nothing is bundled with the build:
this repository ships synthetic records that are labelled as such and can never be verified.

- **A record holds** the manufacturer, product and profile name, material, base metal thickness,
  coating, effective cover width, minimum pitch, maximum sheet length, both laps, the fixing
  rule, the sheet rate and the flashing girth, plus an effective date.
- **Verification is an explicit operator act.** It records the source document, that document's own
  revision, who checked it and when. A record with a value missing, or with evidence missing,
  cannot be verified — the screen names exactly what is missing.
- **The state is derived, never typed.** `PLACEHOLDER` means nothing has been entered yet (this
  includes every synthetic record), `PARTIAL` means values are present but the evidence is not
  complete, `VERIFIED` means all of it is present and signed. Editing any value withdraws the
  verification, because the numbers that were checked are no longer in the record.
- **Revisions are kept.** Changing a specification that has been verified, or that a job or
  calculation already points at, writes the previous specification to `catalogue_revisions` and
  moves the product to the next revision. Stored revisions can be read and inserted, never
  rewritten or deleted — the database refuses both, and `save_workspace` inserts them without an
  update path.
- **Traceability runs both ways.** A calculation snapshot records the product and the revision it
  priced against, a quote or invoice snapshot records the revision it was issued against, and the
  catalogue shows the jobs, the calculations and the earlier revisions that reference a product.
- **Archive instead of deleting.** An archived product keeps its history and stays visible under
  its own filter, but is no longer offered on a new job and can never reach order grade.
- **Order-grade eligibility** is one function: everything present, every piece of evidence present,
  record type real, not archived. The catalogue, the job screen and the document screens all read
  that same answer, and the blocked reason is stated in words rather than shown as a lock icon.

Tests: `src/domain/catalogue.test.ts` (rules), `src/pages/catalogue/*.test.tsx` (what the operator
sees), `src/data/cataloguePersistence.test.ts` (row mapping and the collection order),
`supabase/tests/catalogue_verification_test.sql` (constraints, immutability, RLS) and the API
integration suite (a product, its revision and a calculation, over the real stack).

## Roof outline and geometry revisions

A roof is measured as one outline divided into planes, not as loose rectangles. The **Roof
outline** tab does that:

- Corners are dragged with the pointer (touch or mouse), a click on an edge inserts a corner,
  and a trace places corners on a snapping grid. Undo and redo cover the session.
- An outline divides as a skillion, a gable or a hip. Every plane carries its own pitch and
  fall, and can be split across the fall (a ridge) or along it (a panel), joined, or removed.
- Ridge, hip, valley, eave, barge, apron and box gutter edges are derived from the geometry.
  An edge the drawing cannot settle is marked *proposed* until the operator corrects it.
- Each save is a revision: outline, planes, edges, measurements, provenance, the AI proposal it
  started from, and a fingerprint over all of it. Accepting a revision replaces the job's
  planes, so the layout, the 3D model and the quantities follow it; the previous revision is
  marked superseded, never deleted, and documents already issued keep their own copy.
- Revisions are stored in `roof_geometry_revisions` and written in the same single transaction
  as the rest of the workspace. The database refuses to rewrite the geometry of an accepted
  revision, and revision numbers are unique per job so two devices cannot silently overwrite
  each other.

## Roofing calculation method

Sheet lengths, roof area and flashing quantities follow the Australian sheet-roofing method
(Stramit's *Roofing Installation Guide*), implemented in the engine rather than in a
spreadsheet formula:

| Figure | Rule | Where |
| --- | --- | --- |
| Slope factor | `1 / cos(pitch)`. Pitch in whole micro-degrees; cosine from a quarter-degree table with linear interpolation; factor rounded to a millionth | `src/domain/pitch.ts` |
| Sheet length | `(horizontal run + gutter overhang) x slope factor` | `src/domain/layout.ts` |
| Roof area | `adjusted plan area x slope factor`, per plane at its own pitch | `src/domain/roof3d.ts` |
| Hip factor | `sqrt(2 + tan(pitch)^2)` — the 3D length of a 45 degree hip per millimetre of half-span | `src/domain/pitch.ts` |
| Hip capping | `(half-span + overhang) x hip factor x hips`. The hip count comes from the model | `src/domain/flashingRules.ts` |
| Ridge capping | `(building length - building width) x 1.05` for a rectangular hipped roof; otherwise the model's own ridge run with the same 5% allowance | `src/domain/flashingRules.ts` |

**The overhang is applied on plan, once.** The job carries a gutter overhang (50 mm by
default) and a plane can override it. It is added to the ridge-to-fascia run *before* the
slope factor, so it reaches both the sheeted area and every sheet length. A plane is stored
up the slope, so the run is recovered with the cosine first and the factor is applied once.
A hip or barge capping runs to the corner of the gutter, so `suggestFlashings` extends those
runs past the eave; a ridge, valley, apron or eave line is not extended.

**Laps are per category and named.** Only the ridge carries a trade allowance (5%). Hip,
valley, barge, apron, box gutter and eave are quoted as the measured run with the allowance
left separate and marked *not set*, because a blanket percentage would over-order a barge
run in one piece. Every quantity carries a rule version (`ssp-sheet-length-1.0.0`,
`ssp-flashing-1.0.0`) and the BOM keeps the base run, the lap and the ordered quantity apart.

The **Sheet layout** tab shows the arithmetic per plane — run, overhang, run plus overhang,
pitch, slope factor and sheet length — so a sheet length can be checked by hand.

### Rounding and precision

Geometry is integer millimetres throughout. Pitch is whole micro-degrees. The slope factor
is the only rounded intermediate: it is held to a millionth, which is under 0.05 mm over a
20 m slope. A hand calculation that uses the trade's three-decimal 1.155 therefore differs
from the engine by under a millimetre on a 4 m run: the difference is in the factor's
rounding, not in the method, and it is reported rather than hidden.

### Assumptions and ambiguities

- The default 50 mm overhang is a setting, shown on screen against every plane; it is never a
  hidden constant. 0 mm is an accepted answer where the sheet finishes at the fascia.
- Whether the fascia or the wall line is measured to is not recorded per plane. The overhang
  is stated as a horizontal projection past the measured eave, which is what the geometry
  uses.
- A hip and a barge are extended past the eave; a valley is not. A valley that is intended to
  run through to the gutter line needs its run corrected on the **Roof** tab, where flashing
  runs are measured and recorded against their source.
- Purlins, battens, insulation and fixings follow the product rules in the catalogue. A
  missing rule produces an unverified line, never an invented quantity.
- The Stramit manual figures are used as a cross-check, not as a fallback: on a roof the
  manual's assumptions do not describe (unequal pitches, L shapes, skillions with hips), the
  model's own geometry is the quantity and the manual figure is withheld.

## Aerial capture and AI analysis

The job workspace has an **Aerial & AI** tab with two ways in.

**The map.** Search a street address, fly to the property on MapTiler satellite imagery, frame
it, then **capture the view**. The capture is a frozen raster whose scale is known, and the roof
is traced on that — by hand, or from the detector's proposal — before it is sent to the roof
editor. A live map is never measured from: it can be zoomed or panned a pixel at a time, so a
polygon drawn on it would have no stable size. North-up is enforced (rotation and pitch are
disabled), because the scale calculation assumes the pixel grid is the ground grid turned square.

Configuration: `VITE_MAPTILER_API_KEY` in `.env.local` (and in the hosting build settings for a
deployed build). Use a MapTiler Cloud **public browser key**, restricted by origin in the
MapTiler dashboard, with the *Satellite* tiles and *Geocoding* APIs enabled. The key is compiled
into the page — that is what a browser key is for — so a MapTiler **service token** must never be
used here: it bypasses those restrictions. With no key the tab says so and the image path below
still works.

Where the numbers come from: the ground sample distance of a capture is derived from the Web
Mercator tile scheme — `40075016.686 m · cos(latitude) / (512 · 2^zoom)` per CSS pixel, divided by
the device pixel ratio — and recorded with the geometry, together with the provider, the zoom,
the centre, the capture size and the capture time. The map is capped at the provider's native
maximum zoom so the raster is never upsampled into pixels finer than the imagery behind them.
A capture is **estimate grade**: the imagery is not a survey, and an on-site measurement is still
what makes a job order grade. `src/domain/mapCapture.ts` holds this, with tests.

**An image you already have.** Load a file, or an imagery export URL, let the local AI service
propose candidate buildings and roofs, choose the right one, state the image resolution, and
read the plan area and perimeter.

- The service is optional. `VITE_AI_SERVICE_URL` points at a local service; when that service
  or one of its models is missing, the tab says which model is missing and manual capture
  continues to work.
- Models run locally (Qwen3-VL-8B-Instruct through llama.cpp, GroundingDINO, SAM 2.1). See
  `ai-service/README.md` for installation, weights and the performance you should expect.
- A proposal is not a measurement. Imagery becomes metres only through a resolution the
  operator declares, or through control points; the transform, residuals and quality grade
  are in `src/domain/geo.ts`. Aerial evidence is recorded as **estimate grade** and can never
  raise a job to order grade, which still needs an on-site measurement.
- Plan area only: pitch is applied per plane in the Roof tab, so a hipped and a gabled section
  are never averaged into one slope factor.

Tests: `python3 -m unittest discover -s ai-service/tests -t ai-service` (service geometry and
contract) and `npm test` (client, georeferencing, measurement).
