-- A quote records the roof revision it was priced from.
--
-- A quote is a commercial offer for one geometry. Storing only the document hash made
-- it impossible to tell whether the roof had changed since the price was agreed, so an
-- accepted quote could be invoiced against a different roof. The fingerprint uses the
-- same ssp.geometry-approval/1 namespace as the operator approval, so the two can be
-- compared directly.
--
-- Existing quotes keep a null fingerprint: the geometry they were priced from cannot be
-- reconstructed, and guessing it would manufacture a provenance claim that was never
-- made. They are labelled as unrecorded in the application until superseded.

alter table public.quotes
  add column if not exists geometry_fingerprint text;

comment on column public.quotes.geometry_fingerprint is
  'ssp.geometry-approval/1 fingerprint of the roof revision this quote was priced from. Null on quotes issued before revisions were stamped.';

alter table public.quotes
  add constraint quotes_geometry_fingerprint_format
  check (geometry_fingerprint is null or geometry_fingerprint ~ '^[0-9a-f]{16}$');
