# Brand assets

`logo.png` is the Mitchell's Metal Roofing logo used on quotes and invoices, in the on-screen
document preview and in the rendered PDF. Keep that exact name and path.

## Where the file came from

The supplied artwork (`public/brand/logo.png`, 2048 × 1372) has no alpha channel. Its background is
a drawn transparency grid — neutral near-white squares in two alternating tones (about 244 and 253)
— plus a soft drop shadow painted for a white page. No layered or vector original is in the
repository.

`logo.png` is rebuilt from that file: the near-white neutral region connected to the border is
removed, together with the enclosed pockets of the same grid trapped inside the emblem, and the
result is reduced to 1137 × 635 with premultiplied sampling so the edges stay clean. Nothing is
redrawn or retouched; emblem, lettering, highlights, outlines and the painted shadow are the
supplied pixels.

Two consequences worth knowing:

- The painted drop shadow belongs to a white page, so the logo is used only on light document
  surfaces (`doc-preview` and the PDF page). Do not place it on the dark app chrome.
- A faint trace of the grid survives in a few enclosed highlights inside the emblem. It is not
  visible at the sizes the documents use.

A vector or layered original would remove both caveats; until one is supplied, this file is the only
source.

## Rules the renderer keeps

- PNG or JPEG. Alpha is preserved.
- Drawn at up to 150 × 56 pt on the PDF letterhead, aspect ratio kept, with the business name and
  details below it.
- If the file is missing, unreadable or not an image, the document renders without it. A quote is
  never blocked by a missing asset.
