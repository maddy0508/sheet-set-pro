-- An invoice bills the roof revision its source quote was priced from.
--
-- The invoice already recorded its source quote, but not the geometry behind it. If the
-- roof changed between drafting and issuing, the invoice could be issued for a revision
-- nobody priced. Stamping the invoice at draft time lets issue be refused when the roof
-- on screen no longer matches, even if the quote record later becomes hard to interpret.
--
-- Existing invoices keep a null fingerprint: the revision they billed cannot be
-- reconstructed, and guessing it would manufacture provenance that was never recorded.
-- They are labelled as unrecorded and must be re-drafted from a current quote to issue.

alter table public.invoices
  add column if not exists geometry_fingerprint text;

comment on column public.invoices.geometry_fingerprint is
  'ssp.geometry-approval/1 fingerprint of the roof revision this invoice bills, copied from the source quote. Null on invoices drafted before revisions were stamped.';

alter table public.invoices
  add constraint invoices_geometry_fingerprint_format
  check (geometry_fingerprint is null or geometry_fingerprint ~ '^[0-9a-f]{16}$');

-- The revision stamp is part of what an issued document froze. The earlier history
-- triggers predate the geometry columns, so replace both to keep the stamps immutable.

create or replace function public.protect_quote_history()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'DELETE' then
    if old.issued_at is not null then
      raise exception 'Quote % was issued and cannot be deleted.', old.number using errcode = 'P0001';
    end if;
    return old;
  end if;

  if old.issued_at is not null then
    if new.lines is distinct from old.lines
       or new.totals is distinct from old.totals
       or new.number is distinct from old.number
       or new.fingerprint is distinct from old.fingerprint
       or new.geometry_fingerprint is distinct from old.geometry_fingerprint
       or new.snapshot is distinct from old.snapshot
       or new.issued_at is distinct from old.issued_at
       or new.gst_applied is distinct from old.gst_applied
       or new.gst_rate_bp is distinct from old.gst_rate_bp
       or new.revision is distinct from old.revision
       or new.job_id is distinct from old.job_id
       or new.business_id is distinct from old.business_id
       or new.created_at is distinct from old.created_at then
      raise exception 'Quote % was issued; only its acceptance status may change.', old.number
        using errcode = 'P0001';
    end if;
  end if;

  return new;
end;
$$;

create or replace function public.protect_invoice_history()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'Invoices are never deleted; void them instead.' using errcode = 'P0001';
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
