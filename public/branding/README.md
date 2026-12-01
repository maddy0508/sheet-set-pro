# Brand assets

`logo.png` is the Mitchell's Metal Roofing logo used on quotes and invoices, in the on-screen
document preview and in the rendered PDF. Keep that exact name and path if you place the file here.

## The file is not in the repository

The artwork is the business's own and is not committed. Replacement artwork is being prepared
separately, so no image is kept here in the meantime. There are two ways to get a logo onto a
document, and neither blocks issuing one:

- Upload it in Settings. It is scaled to fit, stored with the workspace, and captured into the
  snapshot of every document issued afterwards, so a later change cannot rewrite a document that
  has already gone to a customer.
- Or drop the file in at `public/branding/logo.png` and rebuild. It is used only when the business
  has not uploaded one of its own.

## Rules the renderer keeps

- PNG or JPEG. Alpha is preserved.
- Drawn at up to 150 × 56 pt on the PDF letterhead, aspect ratio kept, with the business name and
  details below it.
- If no logo is available, unreadable, or not an image, the document renders without one. A quote
  is never blocked by a missing asset.
- A logo with an opaque white background is only used on light surfaces (`doc-preview` and the PDF
  page), never on the dark app chrome.
