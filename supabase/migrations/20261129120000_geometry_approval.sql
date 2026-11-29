-- Operator approval is bound to the roof revision it approved.
--
-- Approval used to be a job-level boolean with no record of what had been approved, so a
-- job could stay "approved" after a plane was edited. The record now carries the
-- fingerprint of the approved geometry and the moment approval was given, and the
-- database refuses an approved job that does not name both.
--
-- Any existing approval predates the fingerprint and cannot be tied to a revision, so it
-- is withdrawn rather than carried forward as an untraceable manufacturing release. The
-- operator reviews the current geometry and approves it again.

alter table public.jobs
  add column operator_approved_at timestamptz,
  add column operator_approved_fingerprint text;

comment on column public.jobs.operator_approved_at is
  'When the operator approved the geometry. NULL unless operator_approved.';
comment on column public.jobs.operator_approved_fingerprint is
  'ssp.geometry-approval/1 fingerprint of the geometry the operator approved. NULL unless operator_approved.';

update public.jobs
   set operator_approved = false,
       operator_approved_at = null,
       operator_approved_fingerprint = null
 where operator_approved
   and operator_approved_fingerprint is null;

alter table public.jobs
  add constraint jobs_approval_provenance check (
    (operator_approved = false
      and operator_approved_at is null
      and operator_approved_fingerprint is null)
    or
    (operator_approved = true
      and operator_approved_at is not null
      and operator_approved_fingerprint is not null
      and operator_approved_fingerprint ~ '^[0-9a-f]{16}$')
  );
