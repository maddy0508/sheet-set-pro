-- Operator approval provenance: an approval names the geometry it covers, the accepted revision
-- and the calculation snapshot the operator reviewed. Runs after the atomic save suite against
-- the same database. Constraint tests run as the database owner; the write-path tests run as a
-- real signed-in member so the policies and the save function are the ones that ship.

\set ON_ERROR_STOP on

truncate tests.results restart identity;

insert into public.customers (id, business_id, name, source_type)
values (
  'c0000000-0000-4000-8000-0000000000a1',
  '00000000-0000-4000-8000-000000000001',
  'Approval Customer',
  'TEST'
)
on conflict (id) do nothing;

insert into public.jobs (id, business_id, customer_id, job_number, title, source_type)
values (
  'd0000000-0000-4000-8000-0000000000a1',
  '00000000-0000-4000-8000-000000000001',
  'c0000000-0000-4000-8000-0000000000a1',
  'J-4001',
  'Approval job',
  'TEST'
)
on conflict (id) do nothing;

select tests.record(
  'jobs record which geometry, revision and calculation an approval covers',
  (select count(*) from information_schema.columns
    where table_schema = 'public' and table_name = 'jobs'
      and column_name in (
        'operator_approved_at',
        'operator_approved_fingerprint',
        'operator_approved_revision_id',
        'operator_approved_snapshot_id'
      )) = 4,
  'operator_approved_at, operator_approved_fingerprint, operator_approved_revision_id, operator_approved_snapshot_id'
);

select tests.expect_count(
  'an unapproved job carries no approval provenance',
  $q$select 1 from public.jobs
      where id = 'd0000000-0000-4000-8000-0000000000a1'
        and operator_approved = false
        and operator_approved_at is null
        and operator_approved_fingerprint is null
        and operator_approved_revision_id is null
        and operator_approved_snapshot_id is null$q$,
  1
);

select tests.expect_error(
  'an approved job without a geometry fingerprint is refused',
  $q$insert into public.jobs (
       business_id, customer_id, job_number, title, source_type, operator_approved, operator_approved_at
     ) values (
       '00000000-0000-4000-8000-000000000001',
       'c0000000-0000-4000-8000-0000000000a1',
       'J-4002', 'No fingerprint', 'TEST', true, '2026-11-29T00:00:00.000Z'
     )$q$,
  'jobs_approval_provenance'
);

select tests.expect_error(
  'an approved job without an approval time is refused',
  $q$insert into public.jobs (
       business_id, customer_id, job_number, title, source_type,
       operator_approved, operator_approved_fingerprint
     ) values (
       '00000000-0000-4000-8000-000000000001',
       'c0000000-0000-4000-8000-0000000000a1',
       'J-4003', 'No timestamp', 'TEST', true, '0123456789abcdef'
     )$q$,
  'jobs_approval_provenance'
);

select tests.expect_error(
  'an approval fingerprint that is not the ssp.geometry-approval/1 form is refused',
  $q$insert into public.jobs (
       business_id, customer_id, job_number, title, source_type,
       operator_approved, operator_approved_at, operator_approved_fingerprint
     ) values (
       '00000000-0000-4000-8000-000000000001',
       'c0000000-0000-4000-8000-0000000000a1',
       'J-4004', 'Malformed fingerprint', 'TEST', true, '2026-11-29T00:00:00.000Z', 'not-a-fingerprint'
     )$q$,
  'jobs_approval_provenance'
);

select tests.expect_error(
  'an unapproved job cannot keep a stale approval fingerprint',
  $q$insert into public.jobs (
       business_id, customer_id, job_number, title, source_type,
       operator_approved, operator_approved_fingerprint
     ) values (
       '00000000-0000-4000-8000-000000000001',
       'c0000000-0000-4000-8000-0000000000a1',
       'J-4005', 'Withdrawn but still fingerprinted', 'TEST', false, '0123456789abcdef'
     )$q$,
  'jobs_approval_provenance'
);

insert into public.jobs (
  id, business_id, customer_id, job_number, title, source_type
) values (
  'd0000000-0000-4000-8000-0000000000a2',
  '00000000-0000-4000-8000-000000000001',
  'c0000000-0000-4000-8000-0000000000a1',
  'J-4009', 'Properly approved', 'TEST'
);

-- A revision and a calculation for the job an approval will name.
insert into public.roof_geometry_revisions (
  id, business_id, job_id, revision, state, outline, planes, provenance, fingerprint, accepted_at
) values (
  'e0000000-0000-4000-8000-0000000000b1',
  '00000000-0000-4000-8000-000000000001',
  'd0000000-0000-4000-8000-0000000000a2',
  1, 'ACCEPTED', '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, 'geometry-fingerprint-1',
  '2026-11-29T00:00:00.000Z'
);

insert into public.calc_snapshots (
  id, business_id, job_id, input_fingerprint, output_fingerprint, engine_version,
  total_sheets, total_sheet_length_mm, area_mm2, blocking_issues, executed_in
) values (
  'f0000000-0000-4000-8000-0000000000c1',
  '00000000-0000-4000-8000-000000000001',
  'd0000000-0000-4000-8000-0000000000a2',
  'calc-in-1', 'calc-out-1', '1.0.0', 10, 40000, 90000000, 0, 'client'
);

select tests.expect_error(
  'an approved job that names no geometry revision is refused',
  $q$insert into public.jobs (
       business_id, customer_id, job_number, title, source_type,
       operator_approved, operator_approved_at, operator_approved_fingerprint
     ) values (
       '00000000-0000-4000-8000-000000000001',
       'c0000000-0000-4000-8000-0000000000a1',
       'J-4006', 'No revision', 'TEST', true, '2026-11-29T00:00:00.000Z', '0123456789abcdef'
     )$q$,
  'jobs_approval_provenance'
);

select tests.expect_error(
  'an approved job that names no calculation is refused',
  $q$insert into public.jobs (
       business_id, customer_id, job_number, title, source_type,
       operator_approved, operator_approved_at, operator_approved_fingerprint,
       operator_approved_revision_id
     ) values (
       '00000000-0000-4000-8000-000000000001',
       'c0000000-0000-4000-8000-0000000000a1',
       'J-4007', 'No calculation', 'TEST', true, '2026-11-29T00:00:00.000Z', '0123456789abcdef',
       'e0000000-0000-4000-8000-0000000000b1'
     )$q$,
  'jobs_approval_provenance'
);

select tests.expect_error(
  'an unapproved job cannot keep a stale revision reference',
  $q$insert into public.jobs (
       business_id, customer_id, job_number, title, source_type,
       operator_approved, operator_approved_revision_id
     ) values (
       '00000000-0000-4000-8000-000000000001',
       'c0000000-0000-4000-8000-0000000000a1',
       'J-4008', 'Withdrawn but still bound', 'TEST', false,
       'e0000000-0000-4000-8000-0000000000b1'
     )$q$,
  'jobs_approval_provenance'
);

update public.jobs
   set operator_approved = true,
       operator_approved_at = '2026-11-29T00:00:00.000Z',
       operator_approved_fingerprint = '0123456789abcdef',
       operator_approved_revision_id = 'e0000000-0000-4000-8000-0000000000b1',
       operator_approved_snapshot_id = 'f0000000-0000-4000-8000-0000000000c1'
 where id = 'd0000000-0000-4000-8000-0000000000a2';

select tests.expect_count(
  'an approval that names its geometry, revision, calculation and time is accepted',
  $q$select 1 from public.jobs
      where id = 'd0000000-0000-4000-8000-0000000000a2'
        and operator_approved = true
        and operator_approved_at = '2026-11-29T00:00:00.000Z'
        and operator_approved_fingerprint = '0123456789abcdef'
        and operator_approved_revision_id = 'e0000000-0000-4000-8000-0000000000b1'
        and operator_approved_snapshot_id = 'f0000000-0000-4000-8000-0000000000c1'$q$,
  1
);

-- A revision and a calculation that belong to the *other* job.
insert into public.roof_geometry_revisions (
  id, business_id, job_id, revision, state, outline, planes, provenance, fingerprint, accepted_at
) values (
  'e0000000-0000-4000-8000-0000000000b2',
  '00000000-0000-4000-8000-000000000001',
  'd0000000-0000-4000-8000-0000000000a1',
  1, 'ACCEPTED', '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, 'geometry-fingerprint-2',
  '2026-11-29T00:00:00.000Z'
);

insert into public.calc_snapshots (
  id, business_id, job_id, input_fingerprint, output_fingerprint, engine_version,
  total_sheets, total_sheet_length_mm, area_mm2, blocking_issues, executed_in
) values (
  'f0000000-0000-4000-8000-0000000000c2',
  '00000000-0000-4000-8000-000000000001',
  'd0000000-0000-4000-8000-0000000000a1',
  'calc-in-2', 'calc-out-2', '1.0.0', 8, 32000, 70000000, 0, 'client'
);

select tests.expect_error(
  'an approval cannot name another job’s geometry revision',
  $q$update public.jobs
        set operator_approved_revision_id = 'e0000000-0000-4000-8000-0000000000b2'
      where id = 'd0000000-0000-4000-8000-0000000000a2'$q$,
  'jobs_approval_revision_job_fk'
);

select tests.expect_error(
  'an approval cannot name another job’s calculation',
  $q$update public.jobs
        set operator_approved_snapshot_id = 'f0000000-0000-4000-8000-0000000000c2'
      where id = 'd0000000-0000-4000-8000-0000000000a2'$q$,
  'jobs_approval_snapshot_job_fk'
);

select tests.expect_error(
  'withdrawing an approval cannot leave the revision behind',
  $q$update public.jobs
        set operator_approved = false,
            operator_approved_at = null,
            operator_approved_fingerprint = null
      where id = 'd0000000-0000-4000-8000-0000000000a2'$q$,
  'jobs_approval_provenance'
);

-- The browser writes through save_workspace, so approval provenance has to survive the real
-- write path as well as a direct insert.
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';

select public.save_workspace(
  '00000000-0000-4000-8000-000000000001',
  null,
  $j${
    "jobs": [{
      "id": "d0000000-0000-4000-8000-0000000000a1",
      "business_id": "00000000-0000-4000-8000-000000000001",
      "customer_id": "c0000000-0000-4000-8000-0000000000a1",
      "job_number": "J-4001",
      "title": "Approval job",
      "site_address": "",
      "status": "measured",
      "notes": "",
      "source_type": "TEST",
      "profile_id": null,
      "crs_epsg": null,
      "operator_approved": true,
      "operator_approved_at": "2026-11-29T01:02:03.000Z",
      "operator_approved_fingerprint": "fedcba9876543210",
      "operator_approved_revision_id": "e0000000-0000-4000-8000-0000000000b2",
      "operator_approved_snapshot_id": "f0000000-0000-4000-8000-0000000000c2",
      "created_at": "2026-11-29T00:00:00.000Z",
      "updated_at": "2026-11-29T00:00:00.000Z"
    }]
  }$j$::jsonb,
  '{}'::jsonb
);

select tests.expect_count(
  'the save path persists the approved geometry, revision and calculation',
  $q$select 1 from public.jobs
      where id = 'd0000000-0000-4000-8000-0000000000a1'
        and operator_approved = true
        and operator_approved_at = '2026-11-29T01:02:03.000Z'
        and operator_approved_fingerprint = 'fedcba9876543210'
        and operator_approved_revision_id = 'e0000000-0000-4000-8000-0000000000b2'
        and operator_approved_snapshot_id = 'f0000000-0000-4000-8000-0000000000c2'$q$,
  1
);

select tests.expect_error(
  'the save path refuses an approval that does not name its geometry',
  $q$select public.save_workspace(
    '00000000-0000-4000-8000-000000000001',
    null,
    $j${
      "jobs": [{
        "id": "d0000000-0000-4000-8000-0000000000a1",
        "business_id": "00000000-0000-4000-8000-000000000001",
        "customer_id": "c0000000-0000-4000-8000-0000000000a1",
        "job_number": "J-4001",
        "title": "Approval job",
        "site_address": "",
        "status": "measured",
        "notes": "",
        "source_type": "TEST",
        "profile_id": null,
        "crs_epsg": null,
        "operator_approved": true,
        "operator_approved_at": "2026-11-29T02:00:00.000Z",
        "created_at": "2026-11-29T00:00:00.000Z",
        "updated_at": "2026-11-29T00:00:00.000Z"
      }]
    }$j$::jsonb,
    '{}'::jsonb
  )$q$,
  'jobs_approval_provenance'
);

select tests.expect_error(
  'the save path refuses an approval that names no calculation',
  $q$select public.save_workspace(
    '00000000-0000-4000-8000-000000000001',
    null,
    $j${
      "jobs": [{
        "id": "d0000000-0000-4000-8000-0000000000a1",
        "business_id": "00000000-0000-4000-8000-000000000001",
        "customer_id": "c0000000-0000-4000-8000-0000000000a1",
        "job_number": "J-4001",
        "title": "Approval job",
        "site_address": "",
        "status": "measured",
        "notes": "",
        "source_type": "TEST",
        "profile_id": null,
        "crs_epsg": null,
        "operator_approved": true,
        "operator_approved_at": "2026-11-29T02:00:00.000Z",
        "operator_approved_fingerprint": "fedcba9876543210",
        "operator_approved_revision_id": "e0000000-0000-4000-8000-0000000000b2",
        "created_at": "2026-11-29T00:00:00.000Z",
        "updated_at": "2026-11-29T00:00:00.000Z"
      }]
    }$j$::jsonb,
    '{}'::jsonb
  )$q$,
  'jobs_approval_provenance'
);

select tests.expect_count(
  'the refused saves left the previous approval untouched',
  $q$select 1 from public.jobs
      where id = 'd0000000-0000-4000-8000-0000000000a1'
        and operator_approved = true
        and operator_approved_at = '2026-11-29T01:02:03.000Z'
        and operator_approved_fingerprint = 'fedcba9876543210'
        and operator_approved_revision_id = 'e0000000-0000-4000-8000-0000000000b2'
        and operator_approved_snapshot_id = 'f0000000-0000-4000-8000-0000000000c2'$q$,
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
  raise notice '% of % approval provenance assertions passed', v_total - v_failed, v_total;
  if v_failed > 0 then
    raise exception '% approval provenance assertions failed', v_failed;
  end if;
end
$$;
