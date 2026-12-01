-- An approval names the roof revision and the calculation it covers.
--
-- Runs after the approval provenance suite against the same database. Constraint tests run as the
-- database owner; the write-path tests run as a real signed-in member so the policies and the save
-- function are the ones that ship.

\set ON_ERROR_STOP on

truncate tests.results restart identity;

insert into public.jobs (id, business_id, customer_id, job_number, title, source_type)
values (
  'd0000000-0000-4000-8000-0000000000b1',
  '00000000-0000-4000-8000-000000000001',
  'c0000000-0000-4000-8000-0000000000a1',
  'J-4101', 'Binding job', 'TEST'
), (
  'd0000000-0000-4000-8000-0000000000b2',
  '00000000-0000-4000-8000-000000000001',
  'c0000000-0000-4000-8000-0000000000a1',
  'J-4102', 'Other binding job', 'TEST'
)
on conflict (id) do nothing;

-- Job b1 has a draft revision, an accepted revision, and a calculation recorded for each.
-- Job b2 has its own accepted revision and calculation, for the cross-job cases.
insert into public.roof_geometry_revisions (
  id, business_id, job_id, revision, state, outline, planes, provenance, fingerprint, accepted_at
) values (
  'e0000000-0000-4000-8000-0000000000d1',
  '00000000-0000-4000-8000-000000000001',
  'd0000000-0000-4000-8000-0000000000b1',
  1, 'DRAFT', '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, 'revision-1', null
), (
  'e0000000-0000-4000-8000-0000000000d2',
  '00000000-0000-4000-8000-000000000001',
  'd0000000-0000-4000-8000-0000000000b1',
  2, 'ACCEPTED', '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, 'revision-2', '2026-11-30T00:00:00.000Z'
), (
  'e0000000-0000-4000-8000-0000000000d3',
  '00000000-0000-4000-8000-000000000001',
  'd0000000-0000-4000-8000-0000000000b2',
  1, 'ACCEPTED', '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, 'revision-1', '2026-11-30T00:00:00.000Z'
)
on conflict (id) do nothing;

insert into public.calc_snapshots (
  id, business_id, job_id, input_fingerprint, output_fingerprint, engine_version,
  total_sheets, total_sheet_length_mm, area_mm2, blocking_issues, executed_in, geometry_revision_id
) values (
  'f0000000-0000-4000-8000-0000000000e1',
  '00000000-0000-4000-8000-000000000001',
  'd0000000-0000-4000-8000-0000000000b1',
  'aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb', 'test/1', 4, 8000, 4000000, 0, 'client',
  'e0000000-0000-4000-8000-0000000000d1'
), (
  'f0000000-0000-4000-8000-0000000000e2',
  '00000000-0000-4000-8000-000000000001',
  'd0000000-0000-4000-8000-0000000000b1',
  'cccccccccccccccc', 'dddddddddddddddd', 'test/1', 6, 12000, 6000000, 0, 'client',
  'e0000000-0000-4000-8000-0000000000d2'
), (
  'f0000000-0000-4000-8000-0000000000e3',
  '00000000-0000-4000-8000-000000000001',
  'd0000000-0000-4000-8000-0000000000b2',
  'eeeeeeeeeeeeeeee', 'ffffffffffffffff', 'test/1', 2, 4000, 2000000, 0, 'client',
  'e0000000-0000-4000-8000-0000000000d3'
)
on conflict (id) do nothing;

select tests.record(
  'jobs record the revision and the calculation an approval covers',
  exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'jobs'
       and column_name = 'operator_approved_revision_id'
  ) and exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'jobs'
       and column_name = 'operator_approved_snapshot_id'
  ),
  'operator_approved_revision_id and operator_approved_snapshot_id'
);

select tests.expect_error(
  'an approval that names a draft revision is refused',
  $q$update public.jobs
        set operator_approved = true,
            operator_approved_at = '2026-11-30T01:00:00.000Z',
            operator_approved_fingerprint = '0123456789abcdef',
            operator_approved_revision_id = 'e0000000-0000-4000-8000-0000000000d1',
            operator_approved_snapshot_id = 'f0000000-0000-4000-8000-0000000000e1'
      where id = 'd0000000-0000-4000-8000-0000000000b1'$q$,
  'accepted roof revision'
);

select tests.expect_error(
  'an approval that names another job''s revision is refused',
  $q$update public.jobs
        set operator_approved = true,
            operator_approved_at = '2026-11-30T01:00:00.000Z',
            operator_approved_fingerprint = '0123456789abcdef',
            operator_approved_revision_id = 'e0000000-0000-4000-8000-0000000000d3',
            operator_approved_snapshot_id = 'f0000000-0000-4000-8000-0000000000e3'
      where id = 'd0000000-0000-4000-8000-0000000000b1'$q$,
  -- The binding trigger reads the revision directly, so it reports this before the composite
  -- foreign key does; both refuse it.
  'accepted roof revision of this job'
);

select tests.expect_error(
  'an approval that names a calculation recorded for another revision is refused',
  $q$update public.jobs
        set operator_approved = true,
            operator_approved_at = '2026-11-30T01:00:00.000Z',
            operator_approved_fingerprint = '0123456789abcdef',
            operator_approved_revision_id = 'e0000000-0000-4000-8000-0000000000d2',
            operator_approved_snapshot_id = 'f0000000-0000-4000-8000-0000000000e1'
      where id = 'd0000000-0000-4000-8000-0000000000b1'$q$,
  'calculation recorded for the approved revision'
);

select tests.expect_error(
  'an approval without a calculation is refused',
  $q$update public.jobs
        set operator_approved = true,
            operator_approved_at = '2026-11-30T01:00:00.000Z',
            operator_approved_fingerprint = '0123456789abcdef',
            operator_approved_revision_id = 'e0000000-0000-4000-8000-0000000000d2'
      where id = 'd0000000-0000-4000-8000-0000000000b1'$q$,
  'jobs_approval_provenance'
);

select tests.expect_count(
  'the refused approvals left the job unapproved',
  $q$select 1 from public.jobs
      where id = 'd0000000-0000-4000-8000-0000000000b1'
        and operator_approved = false
        and operator_approved_revision_id is null$q$,
  1
);

update public.jobs
   set operator_approved = true,
       operator_approved_at = '2026-11-30T01:00:00.000Z',
       operator_approved_fingerprint = '0123456789abcdef',
       operator_approved_revision_id = 'e0000000-0000-4000-8000-0000000000d2',
       operator_approved_snapshot_id = 'f0000000-0000-4000-8000-0000000000e2'
 where id = 'd0000000-0000-4000-8000-0000000000b1';

select tests.expect_count(
  'an approval naming the accepted revision and its calculation is accepted',
  $q$select 1 from public.jobs
      where id = 'd0000000-0000-4000-8000-0000000000b1'
        and operator_approved = true
        and operator_approved_revision_id = 'e0000000-0000-4000-8000-0000000000d2'
        and operator_approved_snapshot_id = 'f0000000-0000-4000-8000-0000000000e2'$q$,
  1
);

-- The browser writes through save_workspace, so the binding has to survive the real write path.
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';

select public.save_workspace(
  '00000000-0000-4000-8000-000000000001',
  null,
  $j${
    "jobs": [{
      "id": "d0000000-0000-4000-8000-0000000000b2",
      "business_id": "00000000-0000-4000-8000-000000000001",
      "customer_id": "c0000000-0000-4000-8000-0000000000a1",
      "job_number": "J-4102",
      "title": "Other binding job",
      "site_address": "",
      "status": "measured",
      "notes": "",
      "source_type": "TEST",
      "profile_id": null,
      "crs_epsg": null,
      "operator_approved": true,
      "operator_approved_at": "2026-11-30T02:00:00.000Z",
      "operator_approved_fingerprint": "abcdef0123456789",
      "operator_approved_revision_id": "e0000000-0000-4000-8000-0000000000d3",
      "operator_approved_snapshot_id": "f0000000-0000-4000-8000-0000000000e3",
      "created_at": "2026-11-30T00:00:00.000Z",
      "updated_at": "2026-11-30T00:00:00.000Z"
    }]
  }$j$::jsonb,
  '{}'::jsonb
);

select tests.expect_count(
  'the save path persists the revision and the calculation',
  $q$select 1 from public.jobs
      where id = 'd0000000-0000-4000-8000-0000000000b2'
        and operator_approved = true
        and operator_approved_revision_id = 'e0000000-0000-4000-8000-0000000000d3'
        and operator_approved_snapshot_id = 'f0000000-0000-4000-8000-0000000000e3'$q$,
  1
);

select tests.expect_error(
  'the save path refuses an approval naming a calculation from another revision',
  $q$select public.save_workspace(
    '00000000-0000-4000-8000-000000000001',
    null,
    $j${
      "jobs": [{
        "id": "d0000000-0000-4000-8000-0000000000b2",
        "business_id": "00000000-0000-4000-8000-000000000001",
        "customer_id": "c0000000-0000-4000-8000-0000000000a1",
        "job_number": "J-4102",
        "title": "Other binding job",
        "site_address": "",
        "status": "measured",
        "notes": "",
        "source_type": "TEST",
        "profile_id": null,
        "crs_epsg": null,
        "operator_approved": true,
        "operator_approved_at": "2026-11-30T03:00:00.000Z",
        "operator_approved_fingerprint": "abcdef0123456789",
        "operator_approved_revision_id": "e0000000-0000-4000-8000-0000000000d3",
        "operator_approved_snapshot_id": "f0000000-0000-4000-8000-0000000000e2",
        "created_at": "2026-11-30T00:00:00.000Z",
        "updated_at": "2026-11-30T00:00:00.000Z"
      }]
    }$j$::jsonb,
    '{}'::jsonb
  )$q$,
  'calculation recorded for the approved revision'
);

reset role;

select tests.expect_count(
  'the refused save left the earlier approval and its binding untouched',
  $q$select 1 from public.jobs
      where id = 'd0000000-0000-4000-8000-0000000000b2'
        and operator_approved = true
        and operator_approved_at = '2026-11-30T02:00:00.000Z'
        and operator_approved_snapshot_id = 'f0000000-0000-4000-8000-0000000000e3'$q$,
  1
);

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
  raise notice '% of % approval binding assertions passed', v_total - v_failed, v_total;
  if v_failed > 0 then
    raise exception '% approval binding assertions failed', v_failed;
  end if;
end
$$;
