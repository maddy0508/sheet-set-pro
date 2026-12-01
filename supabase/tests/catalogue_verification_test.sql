-- Verified product catalogue: evidence, revisions and access control.
-- Runs after the migrations, as the same real roles the application uses.
--
--   bash scripts/test-db.sh
--
-- The rules under test are the ones that stop invented data reaching a roof: a record cannot
-- claim to be verified without a document, a signature and a date; synthetic data can never be
-- verified; a stored revision can never be rewritten; and only the owning business can read it.

\set ON_ERROR_STOP on

-- Fixtures ------------------------------------------------------------------
insert into auth.users (id, email) values
  ('11111111-1111-4111-8111-111111111111', 'owner@example.invalid'),
  ('22222222-2222-4222-8222-222222222222', 'other@example.invalid')
on conflict (id) do nothing;

insert into public.businesses (id, display_name)
values ('00000000-0000-4000-8000-000000000002', 'Other Roofing (test)')
on conflict (id) do nothing;

insert into public.members (business_id, user_id, role)
values ('00000000-0000-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', 'owner')
on conflict do nothing;

-- The owner of the workspace the seed created.
set role authenticated;
set request.jwt.claims = '{"role":"authenticated","sub":"11111111-1111-4111-8111-111111111111","business_id":"00000000-0000-4000-8000-000000000001"}';

-- Verification cannot be typed in -------------------------------------------------
select tests.expect_error(
  'a verified product without a source document is refused',
  $q$update public.catalogue_profiles
       set verification_state = 'VERIFIED', price_basis = 'ENTERED', source_type = 'REAL',
           verified_at = now(), verified_by = 'Owner', source_revision = 'Rev 1'
     where id = 'cat-syn-1'$q$,
  'catalogue_verified_evidence'
);

select tests.expect_error(
  'a verified product on synthetic data is refused',
  $q$update public.catalogue_profiles
       set verification_state = 'VERIFIED', source_type = 'SYNTHETIC', price_basis = 'ENTERED',
           verified_at = now(), verified_by = 'Owner', source_document = 'Manual', source_revision = 'Rev 1'
     where id = 'cat-syn-1'$q$,
  'catalogue_verified_evidence'
);

select tests.expect_error(
  'a verified product without a person attached is refused',
  $q$update public.catalogue_profiles
       set verification_state = 'VERIFIED', price_basis = 'ENTERED', source_type = 'REAL',
           verified_at = now(), verified_by = '  ', source_document = 'Manual', source_revision = 'Rev 1'
     where id = 'cat-syn-1'$q$,
  'catalogue_verified_evidence'
);

update public.catalogue_profiles
   set verification_state = 'VERIFIED', price_basis = 'ENTERED', source_type = 'REAL',
       verified_at = '2026-11-20T00:00:00Z', verified_by = 'Owner',
       source_document = 'Example installation manual', source_revision = 'Rev 4'
 where id = 'cat-syn-1';

select tests.record(
  'a verified product with a document, a signature and a date is accepted',
  (select verification_state = 'VERIFIED' and source_type = 'REAL'
     from public.catalogue_profiles where id = 'cat-syn-1'),
  'the record carries its evidence'
);

-- Revisions are append-only ------------------------------------------------------
insert into public.catalogue_revisions (business_id, profile_id, revision, superseded_by_revision, spec)
values (
  '00000000-0000-4000-8000-000000000001', 'cat-syn-1', 'dev-1', '1',
  '{"name":"Synthetic Corrugated 0.42","effectiveCoverMm":762,"verificationState":"PLACEHOLDER"}'::jsonb
);

-- Revisions are append-only twice over: the table grants insert and select but never update or
-- delete, and the guard trigger refuses the same writes even for the owner.
select tests.expect_error(
  'a stored catalogue revision cannot be rewritten',
  $q$update public.catalogue_revisions
       set spec = '{"name":"Quietly changed"}'::jsonb
     where profile_id = 'cat-syn-1'$q$,
  'permission denied'
);

select tests.expect_error(
  'a stored catalogue revision cannot be deleted',
  $q$delete from public.catalogue_revisions where profile_id = 'cat-syn-1'$q$,
  'permission denied'
);

select tests.expect_error(
  'a revision number is unique per product',
  $q$insert into public.catalogue_revisions (business_id, profile_id, revision, superseded_by_revision, spec)
     values ('00000000-0000-4000-8000-000000000001', 'cat-syn-1', 'dev-1', '2', '{}'::jsonb)$q$,
  'duplicate key'
);

-- A calculation records the product revision it used ------------------------------
insert into public.customers (id, business_id, name) values
  ('cccccccc-1111-4111-8111-000000000001', '00000000-0000-4000-8000-000000000001', 'Catalogue Test Customer');
insert into public.jobs (id, business_id, customer_id, job_number, title, profile_id) values
  ('dddddddd-1111-4111-8111-000000000001', '00000000-0000-4000-8000-000000000001',
   'cccccccc-1111-4111-8111-000000000001', 'J-CAT-1', 'Catalogue test roof', 'cat-syn-1');

insert into public.calc_snapshots (
  business_id, job_id, input_fingerprint, output_fingerprint, engine_version,
  total_sheets, total_sheet_length_mm, area_mm2, blocking_issues, executed_in,
  is_authoritative, profile_id, catalogue_revision
) values (
  '00000000-0000-4000-8000-000000000001', 'dddddddd-1111-4111-8111-000000000001',
  'in', 'out', 'test', 4, 14400, 43200000, 0, 'client', false, 'cat-syn-1', 'dev-1'
);

select tests.record(
  'a calculation keeps the product revision it priced against',
  (select catalogue_revision = 'dev-1' and profile_id = 'cat-syn-1'
     from public.calc_snapshots where job_id = 'dddddddd-1111-4111-8111-000000000001'),
  'the snapshot names its catalogue revision'
);

-- Saving the catalogue and its revisions is one transaction ------------------------
select public.save_workspace(
  '00000000-0000-4000-8000-000000000001',
  null,
  jsonb_build_object(
    'catalogue_profiles', jsonb_build_array(jsonb_build_object(
      'id', 'cat-real-1',
      'business_id', '00000000-0000-4000-8000-000000000001',
      'manufacturer', 'Example Roofing',
      'name', 'Corrugated 0.42',
      'material', 'Steel',
      'coating', 'AZ150',
      'effective_cover_mm', 762,
      'min_pitch_deg', 5,
      'max_length_mm', 8200,
      'lap_longitudinal_mm', 0,
      'lap_transverse_mm', 150,
      'sheet_price_cents_per_m', 2350,
      'fixing_per_sheet', 12,
      'flashing_girth_mm', 200,
      'verification_state', 'VERIFIED',
      'price_basis', 'ENTERED',
      'source_type', 'REAL',
      'source_document', 'Example installation manual',
      'source_revision', 'Rev 4',
      'verified_at', '2026-11-20T00:00:00Z',
      'verified_by', 'Owner',
      'revision', '1',
      'effective_from', '2026-07-01'
    )),
    'catalogue_revisions', jsonb_build_array(jsonb_build_object(
      'id', 'eeeeeeee-1111-4111-8111-000000000001',
      'business_id', '00000000-0000-4000-8000-000000000001',
      'profile_id', 'cat-real-1',
      'revision', '0',
      'superseded_at', '2026-11-21T00:00:00Z',
      'superseded_by_revision', '1',
      'spec', '{"effectiveCoverMm":760,"verificationState":"PARTIAL"}'::jsonb
    ))
  ),
  '{}'::jsonb
);

select tests.record(
  'a workspace save writes the product and its revision together',
  (select count(*) from public.catalogue_profiles where id = 'cat-real-1') = 1
  and (select count(*) from public.catalogue_revisions where profile_id = 'cat-real-1') = 1,
  'both rows are present'
);

select tests.expect_error(
  'a save that writes a revision the product does not own is rolled back',
  $q$select public.save_workspace(
       '00000000-0000-4000-8000-000000000001',
       null,
       jsonb_build_object(
         'catalogue_profiles', jsonb_build_array(jsonb_build_object(
           'id', 'cat-real-2',
           'business_id', '00000000-0000-4000-8000-000000000001',
           'manufacturer', 'Example Roofing', 'name', 'Imaginary product', 'material', 'Steel',
           'verification_state', 'PLACEHOLDER', 'price_basis', 'SYNTHETIC', 'source_type', 'SYNTHETIC',
           'revision', '1'
         )),
         'catalogue_revisions', jsonb_build_array(jsonb_build_object(
           'id', 'eeeeeeee-1111-4111-8111-000000000002',
           'business_id', '00000000-0000-4000-8000-000000000001',
           'profile_id', 'no-such-product',
           'revision', '1',
           'superseded_by_revision', '2',
           'spec', '{}'::jsonb
         ))
       ),
       '{}'::jsonb)$q$,
  'foreign key'
);

select tests.expect_zero(
  'the product from the failed save was not written',
  $q$select 1 from public.catalogue_profiles where id = 'cat-real-2'$q$
);
select tests.expect_zero(
  'the revision from the failed save was not written',
  $q$select 1 from public.catalogue_revisions where id = 'eeeeeeee-1111-4111-8111-000000000002'$q$
);

-- Product detail columns travel through the real save path ----------------------
select public.save_workspace(
  '00000000-0000-4000-8000-000000000001',
  null,
  jsonb_build_object('catalogue_profiles', jsonb_build_array(jsonb_build_object(
    'id', 'cat-detail-1',
    'business_id', '00000000-0000-4000-8000-000000000001',
    'manufacturer', 'Example Roofing Pty Ltd',
    'name', 'Detail Test 0.42',
    'category', 'Roofing sheet',
    'material', 'Steel',
    'thickness_mm', 0.42,
    'coating', 'AZ150',
    'weight_kg_per_m2', 4.2,
    'effective_cover_mm', 762,
    'min_pitch_deg', 5,
    'max_length_mm', 8200,
    'min_length_mm', 600,
    'lap_longitudinal_mm', 0,
    'lap_transverse_mm', 150,
    'sheet_price_cents_per_m', 2350,
    'fixing_per_sheet', 12,
    'flashing_girth_mm', 200,
    'technical_notes', 'Fasten per the printed manual.',
    'source_type', 'REAL',
    'price_basis', 'ENTERED',
    'source_note', '',
    'source_document', '',
    'source_revision', '',
    'revision', '1',
    'effective_from', '2026-12-01'
  ))),
  '{}'::jsonb
);

select tests.record(
  'a product saves its category, weight, minimum length and technical notes',
  (select category = 'Roofing sheet'
          and weight_kg_per_m2 = 4.2
          and min_length_mm = 600
          and technical_notes = 'Fasten per the printed manual.'
     from public.catalogue_profiles where id = 'cat-detail-1'),
  'the detail columns round-trip through save_workspace'
);

-- An older client sends only the columns it knows about. The ones it omits keep their values.
select public.save_workspace(
  '00000000-0000-4000-8000-000000000001',
  null,
  jsonb_build_object('catalogue_profiles', jsonb_build_array(jsonb_build_object(
    'id', 'cat-detail-1',
    'business_id', '00000000-0000-4000-8000-000000000001',
    'manufacturer', 'Example Roofing Pty Ltd',
    'material', 'Steel',
    'name', 'Detail Test 0.42 (renamed)'
  ))),
  '{}'::jsonb
);

select tests.record(
  'a save that omits the detail columns leaves them alone',
  (select weight_kg_per_m2 = 4.2 and min_length_mm = 600 and category = 'Roofing sheet'
          and name = 'Detail Test 0.42 (renamed)'
     from public.catalogue_profiles where id = 'cat-detail-1'),
  'an older client cannot wipe a weight it does not know about'
);

select tests.expect_error(
  'a minimum sheet length longer than the maximum is refused',
  $q$update public.catalogue_profiles set min_length_mm = 9000 where id = 'cat-detail-1'$q$,
  'catalogue_length_order'
);

-- Access control ------------------------------------------------------------------
reset role;
set role authenticated;
set request.jwt.claims = '{"role":"authenticated","sub":"22222222-2222-4222-8222-222222222222","business_id":"00000000-0000-4000-8000-000000000002"}';

select tests.expect_zero(
  'another business cannot read the catalogue',
  $q$select 1 from public.catalogue_profiles where business_id = '00000000-0000-4000-8000-000000000001'$q$
);
select tests.expect_zero(
  'another business cannot read the stored revisions',
  $q$select 1 from public.catalogue_revisions where business_id = '00000000-0000-4000-8000-000000000001'$q$
);
select tests.expect_error(
  'another business cannot write a product into this workspace',
  $q$insert into public.catalogue_profiles (id, business_id, manufacturer, name)
     values ('cat-trespass', '00000000-0000-4000-8000-000000000001', 'Trespasser', 'Trespassing product')$q$,
  'row-level security'
);
select tests.expect_error(
  'another business cannot add a revision to this catalogue',
  $q$insert into public.catalogue_revisions (business_id, profile_id, revision, superseded_by_revision, spec)
     values ('00000000-0000-4000-8000-000000000001', 'cat-real-1', '9', '10', '{}'::jsonb)$q$,
  'row-level security'
);

reset role;
set role anon;
set request.jwt.claims = '{"role":"anon"}';
select tests.expect_error(
  'anonymous users cannot read the catalogue',
  'select * from public.catalogue_profiles',
  'permission denied'
);

reset role;
select tests.expect_zero(
  'the trespassing product was never written',
  $q$select 1 from public.catalogue_profiles where id = 'cat-trespass'$q$
);

-- Report -------------------------------------------------------------------------
select n, case when ok then 'PASS' else 'FAIL' end as result, name, detail
  from tests.results where n > (
    select coalesce(max(n), 0) - 25 from tests.results
  )
  order by n;

do $$
declare
  v_failed bigint;
  v_total bigint;
begin
  select count(*) filter (where not ok), count(*) into v_failed, v_total from tests.results;
  if v_failed > 0 then
    raise exception '% of % catalogue assertions failed', v_failed, v_total;
  end if;
  raise notice '% catalogue assertions passed', v_total;
end;
$$;
