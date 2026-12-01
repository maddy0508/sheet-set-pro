# Brand assets

`logo.png` is the Mitchell's Metal Roofing logo. It is used on quotes and invoices, in the
on-screen document preview and in the rendered PDF.

## Where the logo on a document comes from

1. The logo captured with the document when it was issued. A document already with a customer
   keeps the artwork it was sent with, whatever happens in Settings afterwards.
2. Otherwise the logo uploaded in Settings.
3. Otherwise this file.

That order means changing the artwork never rewrites history, and a document is never blocked by
a missing image.

## The file in this directory

Uploaded by the business: 2048 × 1372, 8-bit RGBA, 1.12 MB. It is the supplied artwork with an
alpha channel, so it sits on both light and dark surfaces. The PDF letterhead draws it at up to
150 × 56 pt with the aspect ratio kept, and the business name and details below it.

If a replacement is supplied, keep this name and path. There is no vector or layered original in
the repository; if one arrives, prefer it over the raster for print.

## Rules the renderer keeps

- PNG or JPEG. Alpha is preserved.
- Scaled to fit, never stretched.
- If no logo is available, unreadable, or not an image, the document renders without one.
