-- An approval now names the calculation as well as the geometry.
--
-- 20261129120000_geometry_approval bound approval to a fingerprint of the planes, which catches
-- an edited plane but not a recalculated roof: the fingerprint can still match while the layout
-- the order would be cut from was produced from an older shape. The approval therefore also
-- names the accepted geometry revision and the exact calculation snapshot, and the database
-- refuses an approved job that names neither.
--
-- Existing approvals predate the binding, so they are withdrawn rather than carried forward as
-- an untraceable manufacturing release. The operator reviews the current geometry and approves
-- it again, which records all four facts at once.

alter table public.jobs
  add column operator_approved_revision_id uuid,
  add column operator_approved_snapshot_id uuid;

comment on column public.jobs.operator_approved_revision_id is
  'The accepted roof geometry revision the operator approved. NULL unless operator_approved.';
comment on column public.jobs.operator_approved_snapshot_id is
  'The calculation snapshot the operator approved. NULL unless operator_approved.';

-- A revision or a calculation belonging to another job must not satisfy an approval, so the
-- reference carries the job with it: (id, job_id) is unique on both tables.
create unique index roof_geometry_revisions_id_job_idx on public.roof_geometry_revisions (id, job_id);
create unique index calc_snapshots_id_job_idx on public.calc_snapshots (id, job_id);

alter table public.jobs
  add constraint jobs_approval_revision_job_fk
    foreign key (operator_approved_revision_id, id)
    references public.roof_geometry_revisions (id, job_id) on delete restrict,
  add constraint jobs_approval_snapshot_job_fk
    foreign key (operator_approved_snapshot_id, id)
    references public.calc_snapshots (id, job_id) on delete restrict;

update public.jobs
   set operator_approved = false,
       operator_approved_at = null,
       operator_approved_fingerprint = null
 where operator_approved
   and (operator_approved_revision_id is null or operator_approved_snapshot_id is null);

-- The provenance rule from 20261129120000, extended: an approval is only complete when it names
-- the geometry fingerprint, the revision and the calculation, and a withdrawn approval carries
-- none of them.
alter table public.jobs drop constraint jobs_approval_provenance;

alter table public.jobs
  add constraint jobs_approval_provenance check (
    (operator_approved = false
      and operator_approved_at is null
      and operator_approved_fingerprint is null
      and operator_approved_revision_id is null
      and operator_approved_snapshot_id is null)
    or
    (operator_approved = true
      and operator_approved_at is not null
      and operator_approved_fingerprint is not null
      and operator_approved_revision_id is not null
      and operator_approved_snapshot_id is not null
      and operator_approved_fingerprint ~ '^[0-9a-f]{16}$')
  );
