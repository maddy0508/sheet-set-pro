-- The two job facts an operator states rather than measures: the roof colour the customer chose,
-- and the date the material is wanted on site.
--
-- Both are nullable, and NULL means "not recorded" rather than "unknown default". A colour is
-- never assumed: ordering the wrong one is an expensive way to learn that. `required_by` is a
-- calendar date with no time and no zone, because it is a date the customer cares about, not an
-- instant — a timestamp here would drift by a day either side of UTC midnight.
--
-- No existing row is rewritten: the columns are additive and default to NULL.

alter table public.jobs
  add column colour text
    check (colour is null or length(btrim(colour)) between 1 and 60),
  add column required_by date;

comment on column public.jobs.colour is
  'Roof colour the customer chose, in the operator''s words. NULL means not recorded.';
comment on column public.jobs.required_by is
  'Calendar date the material is wanted on site. NULL means not recorded.';

-- Jobs are looked up by what is due next, so the date is worth an index.
create index jobs_required_by_idx
  on public.jobs (business_id, required_by)
  where required_by is not null;
