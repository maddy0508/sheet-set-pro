# Brand assets

`logo.png` is the Mitchell's Metal Roofing logo used on quotes and invoices, in the on-screen
document preview and in the rendered PDF. Keep that exact name and path.

The artwork as supplied had its background baked in as an opaque near-white field. It has been
keyed to genuine alpha: the background is transparent, and the artwork — emblem, lettering,
highlights, fine outlines, shadows and proportions — is untouched. Checked by compositing over white
and over the dark UI: the two agree everywhere except the soft light glow that surrounds the shapes,
which is part of the artwork itself.

Rules the renderer keeps:

- PNG or JPEG. Alpha is preserved.
- Drawn at up to 150 × 56 pt on the PDF letterhead, aspect ratio kept, with the business name and
  details below it.
- If the file is missing, unreadable or not an image, the document renders without it. A quote is
  never blocked by a missing asset.
