-- Release integrity: an approval names the roof revision and the calculation it was given for.
-- Runs after the atomic save suite against the same database, as the owner, so the constraints
-- are the ones that ship.

\set ON_ERROR_STOP on

truncate tests.results restart identity;

insert into public.customers (id, business_id, name, source_type)
values (
  'c0000000-0000-4000-8000-0000000000f1',
  '00000000-0000-4000-8000-000000000001',
  'Release Customer',
  'TEST'
)
on conflict (id) do nothing;

insert into public.jobs (id, business_id, customer_id, job_number, title, source_type)
values
  (
    'd0000000-0000-4000-8000-0000000000f1',
    '00000000-0000-4000-8000-000000000001',
    'c0000000-0000-4000-8000-0000000000f1',
    'J-5001', 'Release job', 'TEST'
  ),
  (
    'd0000000-0000-4000-8000-0000000000f2',
    '00000000-0000-4000-8000-000000000001',
    'c0000000-0000-4000-8000-0000000000f1',
    'J-5002', 'Other release job', 'TEST'
  )
on conflict (id) do nothing;

select tests.record(
  'jobs record the revision, the calculation and the time of an approval',
  (select count(*) from information_schema.columns
    where table_schema = 'public' and table_name = 'jobs'
      and column_name in (
        'operator_approved_at',
        'operator_approved_revision_id',
        'operator_approved_snapshot_id'
      )) = 3,
  'operator_approved_at, operator_approved_revision_id, operator_approved_snapshot_id'
);

select tests.expect_count(
  'an unapproved job carries no approval binding',
  $q$select 1 from public.jobs
      where id = 'd0000000-0000-4000-8000-0000000000f1'
        and operator_approved = false
        and operator_approved_at is null
        and operator_approved_revision_id is null
        and operator_approved_snapshot_id is null$q$,
  1
);

select tests.expect_error(
  'an approved job without an approval time is refused',
  $q$update public.jobs set operator_approved = true
      where id = 'd0000000-0000-4000-8000-0000000000f1'$q$,
  'jobs_approval_binding'
);

select tests.expect_error(
  'an approved job that names no geometry revision is refused',
  $q$update public.jobs
        set operator_approved = true, operator_approved_at = '2026-11-29T00:00:00.000Z'
      where id = 'd0000000-0000-4000-8000-0000000000f1'$q$,
  'jobs_approval_binding'
);

select tests.expect_error(
  'an approved job that names no calculation is refused',
  $q$update public.jobs
        set operator_approved = true,
            operator_approved_at = '2026-11-29T00:00:00.000Z'
      where id = 'd0000000-0000-4000-8000-0000000000f1'$q$,
  'jobs_approval_binding'
);

insert into public.roof_geometry_revisions (
  id, business_id, job_id, revision, state, outline, planes, provenance, fingerprint, accepted_at
) values (
  'e0000000-0000-4000-8000-0000000000f1',
  '00000000-0000-4000-8000-000000000001',
  'd0000000-0000-4000-8000-0000000000f1',
  1, 'ACCEPTED', '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, 'release-fingerprint-1',
  '2026-11-29T00:00:00.000Z'
);

insert into public.calc_snapshots (
  id, business_id, job_id, input_fingerprint, output_fingerprint, engine_version,
  total_sheets, total_sheet_length_mm, area_mm2, blocking_issues, executed_in
) values (
  'f0000000-0000-4000-8000-0000000000f1',
  '00000000-0000-4000-8000-000000000001',
  'd0000000-0000-4000-8000-0000000000f1',
  'calc-in-f1', 'calc-out-f1', '1.0.0', 10, 40000, 90000000, 0, 'client'
);

select tests.expect_error(
  'an approval that names a revision but no calculation is refused',
  $q$update public.jobs
        set operator_approved = true,
            operator_approved_at = '2026-11-29T00:00:00.000Z',
            operator_approved_revision_id = 'e0000000-0000-4000-8000-0000000000f1'
      where id = 'd0000000-0000-4000-8000-0000000000f1'$q$,
  'jobs_approval_binding'
);

-- A revision and a calculation that belong to the other job.
insert into public.roof_geometry_revisions (
  id, business_id, job_id, revision, state, outline, planes, provenance, fingerprint, accepted_at
) values (
  'e0000000-0000-4000-8000-0000000000f2',
  '00000000-0000-4000-8000-000000000001',
  'd0000000-0000-4000-8000-0000000000f2',
  1, 'ACCEPTED', '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, 'release-fingerprint-2',
  '2026-11-29T00:00:00.000Z'
);

insert into public.calc_snapshots (
  id, business_id, job_id, input_fingerprint, output_fingerprint, engine_version,
  total_sheets, total_sheet_length_mm, area_mm2, blocking_issues, executed_in
) values (
  'f0000000-0000-4000-8000-0000000000f2',
  '00000000-0000-4000-8000-000000000001',
  'd0000000-0000-4000-8000-0000000000f2',
  'calc-in-f2', 'calc-out-f2', '1.0.0', 8, 32000, 70000000, 0, 'client'
);

select tests.expect_error(
  'an approval cannot name another job’s geometry revision',
  $q$update public.jobs
        set operator_approved = true,
            operator_approved_at = '2026-11-29T00:00:00.000Z',
            operator_approved_revision_id = 'e0000000-0000-4000-8000-0000000000f2',
            operator_approved_snapshot_id = 'f0000000-0000-4000-8000-0000000000f1'
      where id = 'd0000000-0000-4000-8000-0000000000f1'$q$,
  'jobs_approval_revision_job_fk'
);

select tests.expect_error(
  'an approval cannot name another job’s calculation',
  $q$update public.jobs
        set operator_approved = true,
            operator_approved_at = '2026-11-29T00:00:00.000Z',
            operator_approved_revision_id = 'e0000000-0000-4000-8000-0000000000f1',
            operator_approved_snapshot_id = 'f0000000-0000-4000-8000-0000000000f2'
      where id = 'd0000000-0000-4000-8000-0000000000f1'$q$,
  'jobs_approval_snapshot_job_fk'
);

update public.jobs
   set operator_approved = true,
       operator_approved_at = '2026-11-29T01:02:03.000Z',
       operator_approved_revision_id = 'e0000000-0000-4000-8000-0000000000f1',
       operator_approved_snapshot_id = 'f0000000-0000-4000-8000-0000000000f1'
 where id = 'd0000000-0000-4000-8000-0000000000f1';

select tests.expect_count(
  'an approval that names its revision, its calculation and its time is accepted',
  $q$select 1 from public.jobs
      where id = 'd0000000-0000-4000-8000-0000000000f1'
        and operator_approved = true
        and operator_approved_at = '2026-11-29T01:02:03.000Z'
        and operator_approved_revision_id = 'e0000000-0000-4000-8000-0000000000f1'
        and operator_approved_snapshot_id = 'f0000000-0000-4000-8000-0000000000f1'$q$,
  1
);

select tests.expect_error(
  'withdrawing an approval cannot leave the revision behind',
  $q$update public.jobs set operator_approved = false
      where id = 'd0000000-0000-4000-8000-0000000000f1'$q$,
  'jobs_approval_binding'
);

update public.jobs
   set operator_approved = false,
       operator_approved_at = null,
       operator_approved_revision_id = null,
       operator_approved_snapshot_id = null
 where id = 'd0000000-0000-4000-8000-0000000000f1';

select tests.expect_count(
  'a withdrawn approval names no geometry and no calculation',
  $q$select 1 from public.jobs
      where id = 'd0000000-0000-4000-8000-0000000000f1'
        and operator_approved = false
        and operator_approved_at is null
        and operator_approved_revision_id is null
        and operator_approved_snapshot_id is null$q$,
  1
);

-- The browser writes through save_workspace, so the binding has to hold on the real write path.
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';

select tests.expect_error(
  'the save path refuses an approval that names no calculation',
  $q$select public.save_workspace(
    '00000000-0000-4000-8000-000000000001',
    null,
    $j${
      "jobs": [{
        "id": "d0000000-0000-4000-8000-0000000000f1",
        "business_id": "00000000-0000-4000-8000-000000000001",
        "customer_id": "c0000000-0000-4000-8000-0000000000f1",
        "job_number": "J-5001",
        "title": "Release job",
        "site_address": "",
        "status": "draft",
        "notes": "",
        "source_type": "TEST",
        "profile_id": null,
        "crs_epsg": null,
        "operator_approved": true,
        "operator_approved_at": "2026-11-29T02:00:00.000Z",
        "operator_approved_revision_id": "e0000000-0000-4000-8000-0000000000f1",
        "created_at": "2026-11-29T00:00:00.000Z",
        "updated_at": "2026-11-29T00:00:00.000Z"
      }]
    }$j$::jsonb,
    '{}'::jsonb
  )$q$,
  'jobs_approval_binding'
);

select public.save_workspace(
  '00000000-0000-4000-8000-000000000001',
  null,
  $j${
    "jobs": [{
      "id": "d0000000-0000-4000-8000-0000000000f1",
      "business_id": "00000000-0000-4000-8000-000000000001",
      "customer_id": "c0000000-0000-4000-8000-0000000000f1",
      "job_number": "J-5001",
      "title": "Release job",
      "site_address": "",
      "status": "draft",
      "notes": "",
      "source_type": "TEST",
      "profile_id": null,
      "crs_epsg": null,
      "operator_approved": true,
      "operator_approved_at": "2026-11-29T02:00:00.000Z",
      "operator_approved_revision_id": "e0000000-0000-4000-8000-0000000000f1",
      "operator_approved_snapshot_id": "f0000000-0000-4000-8000-0000000000f1",
      "created_at": "2026-11-29T00:00:00.000Z",
      "updated_at": "2026-11-29T00:00:00.000Z"
    }]
  }$j$::jsonb,
  '{}'::jsonb
);

select tests.expect_count(
  'the save path persists the revision and the calculation an approval names',
  $q$select 1 from public.jobs
      where id = 'd0000000-0000-4000-8000-0000000000f1'
        and operator_approved = true
        and operator_approved_revision_id = 'e0000000-0000-4000-8000-0000000000f1'
        and operator_approved_snapshot_id = 'f0000000-0000-4000-8000-0000000000f1'$q$,
  1
);

reset role;

-- Report --------------------------------------------------------------------
\echo ''
select n, case when ok then 'PASS' else 'FAIL' end as result, name, detail
from tests.results
order by n;

do $$
declare
  v_total integer;
  v_failed integer;
begin
  select count(*), count(*) filter (where not ok) into v_total, v_failed from tests.results;
  raise notice '% of % release binding assertions passed', v_total - v_failed, v_total;
  if v_failed > 0 then
    raise exception '% release binding assertions failed', v_failed;
  end if;
end
$$;
