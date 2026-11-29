-- A draft invoice that bills a stale roof revision is superseded, never edited.
--
-- The application already refuses to issue an invoice whose roof geometry has changed
-- since drafting. The operator now replaces that draft with a fresh draft from the
-- current quote, and the old row is kept as a superseded record pointing at its
-- replacement. The status check and history trigger must allow that one transition
-- without letting a superseded row be rewritten afterwards.

alter table public.invoices
  drop constraint if exists invoices_status_check;

alter table public.invoices
  add constraint invoices_status_check
  check (status in ('draft', 'issued', 'voided', 'superseded'));

alter table public.invoices
  add column if not exists superseded_by_invoice_id uuid;

comment on column public.invoices.superseded_by_invoice_id is
  'The draft invoice that replaced this stale draft. Set only when status = superseded.';

alter table public.invoices
  add constraint invoices_superseded_link
  check ((status = 'superseded') = (superseded_by_invoice_id is not null));

alter table public.invoices
  add constraint invoices_superseded_same_business
  foreign key (superseded_by_invoice_id, business_id)
  references public.invoices (id, business_id);

create or replace function public.protect_invoice_history()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'Invoices are never deleted; void them instead.' using errcode = 'P0001';
  end if;

  if old.status = 'superseded' then
    raise exception 'Invoice % was superseded; its record cannot change.', old.number
      using errcode = 'P0001';
  end if;

  if old.issued_at is not null then
    if new.status is distinct from old.status and not (old.status = 'issued' and new.status = 'voided') then
      raise exception 'Invoice % was issued; the only permitted change is voiding it.', old.number
        using errcode = 'P0001';
    end if;
    if new.status = old.status and new.void_reason is distinct from old.void_reason then
      raise exception 'Invoice % was issued; its content cannot change.', old.number using errcode = 'P0001';
    end if;
    if new.lines is distinct from old.lines
       or new.totals is distinct from old.totals
       or new.number is distinct from old.number
       or new.fingerprint is distinct from old.fingerprint
       or new.geometry_fingerprint is distinct from old.geometry_fingerprint
       or new.superseded_by_invoice_id is distinct from old.superseded_by_invoice_id
       or new.snapshot is distinct from old.snapshot
       or new.issued_at is distinct from old.issued_at
       or new.gst_registered_snapshot is distinct from old.gst_registered_snapshot
       or new.gst_rate_bp is distinct from old.gst_rate_bp
       or new.job_id is distinct from old.job_id
       or new.business_id is distinct from old.business_id
       or new.created_at is distinct from old.created_at then
      raise exception 'Invoice % was issued; its content cannot change.', old.number using errcode = 'P0001';
    end if;
  end if;

  return new;
end;
$$;
