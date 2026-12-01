-- Catalogue product detail: what kind of product it is, how heavy it is, the shortest length the
-- manufacturer will supply, and the notes printed beside the specification.
--
-- These are ordinary specification columns. `save_workspace` builds its column list from the keys
-- the caller sends, so it carries them without change, and a catalogue revision keeps them because
-- it stores the whole specification as jsonb. Nothing here supplies a value: an absent weight stays
-- null and reads as "not recorded" rather than as a default.

alter table public.catalogue_profiles
  add column if not exists category text not null default '',
  add column if not exists weight_kg_per_m2 numeric(7, 3)
    check (weight_kg_per_m2 is null or weight_kg_per_m2 > 0),
  add column if not exists min_length_mm integer
    check (min_length_mm is null or min_length_mm > 0),
  add column if not exists technical_notes text not null default '';

-- A minimum longer than the maximum describes a sheet that cannot be ordered at all.
alter table public.catalogue_profiles
  drop constraint if exists catalogue_length_order;

alter table public.catalogue_profiles
  add constraint catalogue_length_order check (
    min_length_mm is null
    or max_length_mm is null
    or min_length_mm <= max_length_mm
  );
