-- The gutter overhang becomes a stated setting, and a plane can override it.
--
-- The engine used to add a flat 60 mm "eave allowance" up the slope and a 40 mm "top
-- allowance" with no rule behind either. The overhang is now what it physically is: a
-- horizontal projection past the eave, applied on plan before the slope factor, so it adds
-- both to the sheeted area and to every sheet length.
--
-- `jobs.gutter_overhang_mm` is the setting for the job; `roof_planes.eave_overhang_mm` is a
-- per-plane override, NULL meaning "use the job's". The 50 mm default is the trade's usual
-- gutter projection, and it is shown on screen against every plane, so it is never a hidden
-- assumption. No existing row is otherwise rewritten: the columns are additive.

alter table public.jobs
  add column gutter_overhang_mm integer not null default 50
    check (gutter_overhang_mm >= 0 and gutter_overhang_mm <= 5000);

alter table public.roof_planes
  add column eave_overhang_mm integer
    check (eave_overhang_mm is null or (eave_overhang_mm >= 0 and eave_overhang_mm <= 5000));

comment on column public.jobs.gutter_overhang_mm is
  'Horizontal projection of the sheets past the eave, in millimetres. Included in the sheeted area and every sheet length.';
comment on column public.roof_planes.eave_overhang_mm is
  'Per-plane override of the job gutter overhang. NULL means the job setting applies.';
