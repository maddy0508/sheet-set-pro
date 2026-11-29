-- Release integrity: an operator approval names the roof revision and the calculation it was
-- given for, so a calculation made from an older roof cannot be released.
--
-- This migration is additive on purpose. The fingerprint half of the approval is owned by the
-- geometry-approval migration on main; this one adds its own constraint instead of replacing
-- that one, so both can be applied and both are enforced.

alter table public.jobs
  add column if not exists operator_approved_revision_id uuid,
  add column if not exists operator_approved_snapshot_id uuid,
  add column if not exists operator_approved_at timestamptz;

comment on column public.jobs.operator_approved_revision_id is
  'The roof geometry revision the operator approved. An approval for another revision does not authorise release.';
comment on column public.jobs.operator_approved_snapshot_id is
  'The layout calculation the operator approved. A newer calculation must be approved again.';
comment on column public.jobs.operator_approved_at is
  'When the approval was recorded.';

-- A revision or a calculation satisfies an approval only if it belongs to the same job.
create unique index if not exists roof_geometry_revisions_id_job_id_key
  on public.roof_geometry_revisions (id, job_id);
create unique index if not exists calc_snapshots_id_job_id_key
  on public.calc_snapshots (id, job_id);

alter table public.jobs
  add constraint jobs_approval_revision_job_fk
    foreign key (operator_approved_revision_id, id)
    references public.roof_geometry_revisions (id, job_id)
    on delete restrict,
  add constraint jobs_approval_snapshot_job_fk
    foreign key (operator_approved_snapshot_id, id)
    references public.calc_snapshots (id, job_id)
    on delete restrict;

-- An approval names its revision, its calculation and its time; a withdrawn approval names
-- none of them. Approvals recorded before this migration name neither, so they are withdrawn:
-- an approval that names no geometry cannot authorise a release.
update public.jobs
   set operator_approved = false,
       operator_approved_at = null
 where operator_approved = true
   and (operator_approved_revision_id is null or operator_approved_snapshot_id is null);

alter table public.jobs
  add constraint jobs_approval_binding check (
    (
      operator_approved = true
      and operator_approved_revision_id is not null
      and operator_approved_snapshot_id is not null
      and operator_approved_at is not null
    )
    or (
      operator_approved = false
      and operator_approved_revision_id is null
      and operator_approved_snapshot_id is null
      and operator_approved_at is null
    )
  );
