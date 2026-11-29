alter table public.jobs
  add column operator_approved_revision_id uuid references public.roof_geometry_revisions (id) on delete set null,
  add column operator_approved_snapshot_id uuid references public.calc_snapshots (id) on delete set null,
  add column operator_approved_at timestamptz;

comment on column public.jobs.operator_approved_revision_id is
  'The roof geometry revision the operator approved. An approval for another revision does not authorise release.';
comment on column public.jobs.operator_approved_snapshot_id is
  'The layout calculation the operator approved. A newer calculation must be approved again.';
comment on column public.jobs.operator_approved_at is
  'When the approval was recorded.';

-- An approval that names no geometry cannot authorise release; existing rows keep their flag
-- but gain no revision, so release asks for approval again rather than assuming it.
