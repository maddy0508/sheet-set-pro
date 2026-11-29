-- Verified product catalogue: evidence, revisions and a record of what each calculation used.
--
-- A product specification is a manufacturer fact. The business enters it, records the document
-- it was read from, and verifies it as an explicit act. Changing a verified specification never
-- edits the old one: the previous values are kept in catalogue_revisions and the product moves
-- to a new revision that must be verified again.
--
-- Three rules are enforced here rather than trusted to the application:
--   * a synthetic record can never be labelled verified, and neither can a record priced from
--     synthetic development data;
--   * a stored revision is immutable — it may be read and inserted, never rewritten or deleted;
--   * a calculation records the product and revision it priced against, so a printed layout can
--     be traced back to the specification that produced it.

alter table public.catalogue_profiles
  add column source_document text not null default '',
  add column source_revision text not null default '',
  add column verified_at timestamptz,
  add column verified_by text not null default '',
  add column archived_at timestamptz,
  add column source_type text not null default 'SYNTHETIC'
    check (source_type in ('REAL', 'TEST', 'SYNTHETIC'));

-- Verification needs a source, a signature and a date. Synthetic data can never carry any of it.
alter table public.catalogue_profiles
  drop constraint if exists catalogue_verified_evidence;

alter table public.catalogue_profiles
  add constraint catalogue_verified_evidence check (
    verification_state <> 'VERIFIED'
    or (
      source_type <> 'SYNTHETIC'
      and price_basis = 'ENTERED'
      and verified_at is not null
      and length(btrim(verified_by)) > 0
      and length(btrim(source_document)) > 0
      and length(btrim(source_revision)) > 0
    )
  );

create table public.catalogue_revisions (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses (id) on delete cascade,
  profile_id text not null references public.catalogue_profiles (id) on delete cascade,
  -- The revision label that was replaced, and the label that replaced it.
  revision text not null,
  superseded_at timestamptz not null default now(),
  superseded_by_revision text not null,
  -- The specification exactly as it stood, including the evidence it was verified against.
  spec jsonb not null check (jsonb_typeof(spec) = 'object'),
  unique (business_id, profile_id, revision)
);

create index catalogue_revisions_profile_idx on public.catalogue_revisions (profile_id, superseded_at desc);

alter table public.catalogue_revisions enable row level security;

-- Revisions are append-only: there is no update policy and no delete policy, so neither the
-- application nor a stray client can rewrite history. The trigger below refuses the same thing
-- even for the table owner.
create policy catalogue_revisions_member_select on public.catalogue_revisions
  for select to authenticated using (public.is_member(business_id));
create policy catalogue_revisions_member_insert on public.catalogue_revisions
  for insert to authenticated with check (public.is_member(business_id));

create or replace function public.guard_catalogue_revision()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'A stored catalogue revision cannot be changed or removed. Save a new revision instead.'
    using errcode = '42501';
end;
$$;

create trigger catalogue_revisions_guard
  before update or delete on public.catalogue_revisions
  for each row execute function public.guard_catalogue_revision();

grant select, insert on public.catalogue_revisions to authenticated;

-- A calculation records the product and the catalogue revision it priced against.
alter table public.calc_snapshots
  add column profile_id text references public.catalogue_profiles (id) on delete set null,
  add column catalogue_revision text;

-- The same records are written in the same single transaction as the rest of the workspace.
-- The catalogue revision travels in the same single-transaction save as everything else.
create or replace function public.save_workspace(
  p_business_id uuid,
  p_business jsonb default null,
  p_upserts jsonb default '{}'::jsonb,
  p_deletes jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  -- Parents before children, so a foreign key is satisfied by the time it is checked.
  -- Deletes walk this list backwards, so children go before their parents.
  c_tables constant text[] := array[
    'customers', 'catalogue_profiles', 'catalogue_revisions', 'jobs', 'roof_planes',
    'roof_geometry_revisions', 'flashings', 'measurement_evidence', 'measurements',
    'estimates', 'quotes', 'invoices', 'payments', 'payment_allocations', 'calc_snapshots',
    'supplier_exports', 'activity_events'
  ];
  v_table text;
  v_rows jsonb;
  v_row jsonb;
  v_ids jsonb;
  v_keys text[];
  v_known text[];
  v_columns text;
  v_set text;
  v_id_list text[];
  v_upserted jsonb := '{}'::jsonb;
  v_deleted jsonb := '{}'::jsonb;
  v_count integer;
  i integer;
begin
  if p_business_id is null then
    raise exception 'A workspace save must name the business it belongs to.' using errcode = '22023';
  end if;

  if not public.is_member(p_business_id) then
    raise exception 'You are not a member of this workspace.' using errcode = '42501';
  end if;

  if p_business is not null and jsonb_typeof(p_business) <> 'object' then
    raise exception 'Business settings must be a JSON object.' using errcode = '22023';
  end if;

  if jsonb_typeof(coalesce(p_upserts, '{}'::jsonb)) <> 'object'
     or jsonb_typeof(coalesce(p_deletes, '{}'::jsonb)) <> 'object' then
    raise exception 'A workspace save takes upserts and deletes keyed by table.' using errcode = '22023';
  end if;

  -- A table or business column this function cannot write is refused, never skipped:
  -- a typo that silently wrote nothing would look like a save that worked.
  if exists (
    select 1 from jsonb_object_keys(coalesce(p_upserts, '{}'::jsonb)) as k
     where k <> all (c_tables)
  ) then
    raise exception 'This save cannot write: %.', (
      select string_agg(k, ', ') from jsonb_object_keys(coalesce(p_upserts, '{}'::jsonb)) as k
       where k <> all (c_tables)
    ) using errcode = '22023';
  end if;

  if exists (
    select 1 from jsonb_object_keys(coalesce(p_deletes, '{}'::jsonb)) as k
     where k <> all (c_tables)
  ) then
    raise exception 'This save cannot remove from: %.', (
      select string_agg(k, ', ') from jsonb_object_keys(coalesce(p_deletes, '{}'::jsonb)) as k
       where k <> all (c_tables)
    ) using errcode = '22023';
  end if;

  if p_business is not null and exists (
    select 1 from jsonb_object_keys(p_business) as k
     where k <> all (array[
       'id', 'display_name', 'legal_name', 'abn', 'gst_registered', 'gst_rate_bp',
       'gst_rate_confirmed', 'address', 'email', 'phone', 'labour_rate_cents_per_m2',
       'labour_cost_cents_per_m2', 'default_margin_bp',
       'supplier_name', 'supplier_email', 'supplier_account', 'supplier_notes'
     ])
  ) then
    raise exception 'This save cannot set: %.', (
      select string_agg(k, ', ') from jsonb_object_keys(p_business) as k
       where k <> all (array[
         'id', 'display_name', 'legal_name', 'abn', 'gst_registered', 'gst_rate_bp',
         'gst_rate_confirmed', 'address', 'email', 'phone', 'labour_rate_cents_per_m2',
         'labour_cost_cents_per_m2', 'default_margin_bp',
         'supplier_name', 'supplier_email', 'supplier_account', 'supplier_notes'
       ])
    ) using errcode = '22023';
  end if;

  -- Business settings. Only the columns an operator can edit. `id` is accepted because the
  -- client sends the whole settings row, but it is never assigned: the update is pinned to
  -- p_business_id. A key the caller omits is left as it is rather than nulled.
  if p_business is not null then
    update public.businesses b set
      display_name = case when p_business ? 'display_name'
        then p_business ->> 'display_name' else b.display_name end,
      legal_name = case when p_business ? 'legal_name'
        then p_business ->> 'legal_name' else b.legal_name end,
      abn = case when p_business ? 'abn'
        then p_business ->> 'abn' else b.abn end,
      gst_registered = case when p_business ? 'gst_registered'
        then (p_business ->> 'gst_registered')::boolean else b.gst_registered end,
      gst_rate_bp = case when p_business ? 'gst_rate_bp'
        then (p_business ->> 'gst_rate_bp')::integer else b.gst_rate_bp end,
      gst_rate_confirmed = case when p_business ? 'gst_rate_confirmed'
        then (p_business ->> 'gst_rate_confirmed')::boolean else b.gst_rate_confirmed end,
      address = case when p_business ? 'address'
        then p_business ->> 'address' else b.address end,
      email = case when p_business ? 'email'
        then p_business ->> 'email' else b.email end,
      phone = case when p_business ? 'phone'
        then p_business ->> 'phone' else b.phone end,
      labour_rate_cents_per_m2 = case when p_business ? 'labour_rate_cents_per_m2'
        then (p_business ->> 'labour_rate_cents_per_m2')::integer else b.labour_rate_cents_per_m2 end,
      labour_cost_cents_per_m2 = case when p_business ? 'labour_cost_cents_per_m2'
        then (p_business ->> 'labour_cost_cents_per_m2')::integer else b.labour_cost_cents_per_m2 end,
      default_margin_bp = case when p_business ? 'default_margin_bp'
        then (p_business ->> 'default_margin_bp')::integer else b.default_margin_bp end,
      supplier_name = case when p_business ? 'supplier_name'
        then p_business ->> 'supplier_name' else b.supplier_name end,
      supplier_email = case when p_business ? 'supplier_email'
        then p_business ->> 'supplier_email' else b.supplier_email end,
      supplier_account = case when p_business ? 'supplier_account'
        then p_business ->> 'supplier_account' else b.supplier_account end,
      supplier_notes = case when p_business ? 'supplier_notes'
        then p_business ->> 'supplier_notes' else b.supplier_notes end,
      updated_at = now()
    where b.id = p_business_id;

    if not found then
      raise exception 'Workspace not found.' using errcode = 'P0002';
    end if;
  end if;

  -- Upserts, parents first.
  foreach v_table in array c_tables loop
    v_rows := coalesce(p_upserts -> v_table, '[]'::jsonb);

    if jsonb_typeof(v_rows) <> 'array' then
      raise exception 'Upserts for % must be an array of records.', v_table using errcode = '22023';
    end if;

    if jsonb_array_length(v_rows) = 0 then
      continue;
    end if;

    select array_agg(a.attname::text) into v_known
      from pg_catalog.pg_attribute a
     where a.attrelid = pg_catalog.format('public.%I', v_table)::regclass
       and a.attnum > 0
       and not a.attisdropped;

    for i in 0 .. jsonb_array_length(v_rows) - 1 loop
      v_row := v_rows -> i;

      if jsonb_typeof(v_row) <> 'object' then
        raise exception 'A % record must be a JSON object.', v_table using errcode = '22023';
      end if;

      if v_row ->> 'business_id' is distinct from p_business_id::text then
        raise exception 'A % record cannot be written into another business.', v_table
          using errcode = '42501';
      end if;

      select array_agg(k order by k) into v_keys from jsonb_object_keys(v_row) as k;

      if v_keys is null or not (v_keys <@ v_known) then
        raise exception 'A % record names columns that table does not have: %.', v_table,
          coalesce((select string_agg(k, ', ') from unnest(v_keys) as k where k <> all (v_known)), '')
          using errcode = '42703';
      end if;

      select string_agg(pg_catalog.format('%I', k), ', ' order by k)
        into v_columns from unnest(v_keys) as k;
      select string_agg(pg_catalog.format('%I = excluded.%I', k, k), ', ' order by k)
        into v_set from unnest(v_keys) as k where k <> 'id';

      -- A stored catalogue revision is append-only: a row that already exists is left exactly
      -- as it was, so two devices cannot overwrite each other's history.
      if v_set is null or v_table = 'catalogue_revisions' then
        execute pg_catalog.format(
          'insert into public.%I (%s) select %s from jsonb_populate_record(null::public.%I, $1)'
          ' on conflict (id) do nothing',
          v_table, v_columns, v_columns, v_table
        ) using v_row;
      else
        execute pg_catalog.format(
          'insert into public.%I (%s) select %s from jsonb_populate_record(null::public.%I, $1)'
          ' on conflict (id) do update set %s',
          v_table, v_columns, v_columns, v_table, v_set
        ) using v_row;
      end if;
    end loop;

    v_upserted := v_upserted || jsonb_build_object(v_table, jsonb_array_length(v_rows));
  end loop;

  -- Deletes, children first. A delete that matches nothing is reported rather than
  -- ignored: the row was either removed elsewhere or never belonged to this workspace,
  -- and either way the operator's screen is out of date.
  for i in reverse array_upper(c_tables, 1) .. 1 loop
    v_table := c_tables[i];
    v_ids := coalesce(p_deletes -> v_table, '[]'::jsonb);

    if jsonb_typeof(v_ids) <> 'array' then
      raise exception 'Deletes for % must be an array of ids.', v_table using errcode = '22023';
    end if;

    if jsonb_array_length(v_ids) = 0 then
      continue;
    end if;

    select array_agg(value) into v_id_list from jsonb_array_elements_text(v_ids) as value;

    execute pg_catalog.format('delete from public.%I where id::text = any ($1)', v_table)
      using v_id_list;
    get diagnostics v_count = row_count;

    if v_count <> jsonb_array_length(v_ids) then
      raise exception 'Removing % % record(s) matched only %; reload the workspace before retrying.',
        jsonb_array_length(v_ids), v_table, v_count using errcode = 'P0002';
    end if;

    v_deleted := v_deleted || jsonb_build_object(v_table, v_count);
  end loop;

  return jsonb_build_object('upserted', v_upserted, 'deleted', v_deleted);
end;
$$;
