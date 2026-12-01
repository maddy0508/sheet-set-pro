-- An approval names the roof revision and the calculation it covers.
--
-- The geometry fingerprint was not enough. It hashes the manufacturing planes, so it says the
-- dimensions are the same; it cannot say which revision produced the layout that would be cut,
-- and a recalculation that changes the numbers leaves the planes untouched. The approval now
-- carries two references, and both are constrained to this job.
--
-- Approvals recorded before this migration cannot be backfilled. The approval fingerprint hashes
-- the planes while a revision's fingerprint hashes the traced geometry, so there is no value to
-- match them on, and guessing would turn an unverifiable approval into a verified-looking one.
-- Those approvals are withdrawn instead: operator_approved goes false, the timestamp and
-- fingerprint stay on the row as the trace of what was approved and when, and an activity event
-- says why. A withdrawn approval cannot release a document.

alter table public.jobs
  add column operator_approved_revision_id uuid,
  add column operator_approved_snapshot_id uuid;

comment on column public.jobs.operator_approved_revision_id is
  'The accepted roof revision the operator approved. NULL unless operator_approved.';
comment on column public.jobs.operator_approved_snapshot_id is
  'The calculation recorded for that revision when it was approved. NULL unless operator_approved.';

-- Composite foreign keys need a unique target. Scoping the pair to the job is what makes a
-- cross-job reference impossible rather than merely unlikely.
create unique index roof_geometry_revisions_id_job_idx on public.roof_geometry_revisions (id, job_id);
create unique index calc_snapshots_id_job_idx on public.calc_snapshots (id, job_id);

alter table public.jobs
  add constraint jobs_approval_revision_fkey
    foreign key (operator_approved_revision_id, id)
    references public.roof_geometry_revisions (id, job_id),
  add constraint jobs_approval_snapshot_fkey
    foreign key (operator_approved_snapshot_id, id)
    references public.calc_snapshots (id, job_id);

update public.jobs
   set operator_approved = false
 where operator_approved
   and (operator_approved_revision_id is null or operator_approved_snapshot_id is null);

insert into public.activity_events (business_id, at, type, subject_type, subject_id, detail)
select j.business_id,
       now(),
       'job.approval.withdrawn',
       'job',
       j.id,
       'The approval recorded on ' || to_char(j.operator_approved_at at time zone 'UTC', 'YYYY-MM-DD') ||
       ' was withdrawn because it could not be tied to a roof revision and calculation. ' ||
       'Review the accepted revision and approve it again before any release.'
  from public.jobs j
 where not j.operator_approved
   and j.operator_approved_at is not null
   and j.operator_approved_fingerprint is not null
   and j.operator_approved_revision_id is null
   and j.operator_approved_snapshot_id is null;

alter table public.jobs
  drop constraint jobs_approval_provenance;

-- An approval is either absent, or complete: a time, a fingerprint, a revision and a
-- calculation. An unapproved row may keep its timestamp and fingerprint, which is what a
-- withdrawn approval leaves behind, but it can never keep a binding.
alter table public.jobs
  add constraint jobs_approval_provenance check (
    (operator_approved = false
      and operator_approved_revision_id is null
      and operator_approved_snapshot_id is null)
    or
    (operator_approved = true
      and operator_approved_at is not null
      and operator_approved_fingerprint is not null
      and operator_approved_fingerprint ~ '^[0-9a-f]{16}$'
      and operator_approved_revision_id is not null
      and operator_approved_snapshot_id is not null)
  );

-- The foreign keys say the revision and the calculation belong to this job. They cannot say the
-- revision was the accepted one, or that the calculation was recorded for it, so this does.
create or replace function public.assert_job_approval_binding()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- An incomplete approval is the check constraint's business, and it reports it in the terms the
  -- operator can act on. This only judges a binding that is actually present.
  if not new.operator_approved
     or new.operator_approved_revision_id is null
     or new.operator_approved_snapshot_id is null then
    return new;
  end if;

  if not exists (
    select 1
      from public.roof_geometry_revisions r
     where r.id = new.operator_approved_revision_id
       and r.job_id = new.id
       and r.state = 'ACCEPTED'
  ) then
    raise exception 'An approval must name an accepted roof revision of this job.'
      using errcode = '23514';
  end if;

  if not exists (
    select 1
      from public.calc_snapshots s
     where s.id = new.operator_approved_snapshot_id
       and s.job_id = new.id
       and s.geometry_revision_id = new.operator_approved_revision_id
  ) then
    raise exception 'An approval must name a calculation recorded for the approved revision.'
      using errcode = '23514';
  end if;

  return new;
end;
$$;

create trigger jobs_approval_binding
  before insert or update of operator_approved, operator_approved_revision_id, operator_approved_snapshot_id
  on public.jobs
  for each row execute function public.assert_job_approval_binding();
