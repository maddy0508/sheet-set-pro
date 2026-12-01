import { useState } from 'react';

/**
 * The business logo on a customer-facing document.
 *
 * The document's own logo comes first: it was captured when the document was issued, so a later
 * change in Settings cannot alter a document already with a customer. The asset shipped with the
 * app stands in only when the document has none. Either way a missing image disappears rather than
 * leaving a broken frame.
 */
export function BrandLogo({ height = 40, src }: { height?: number; src?: string | null }) {
  const source = src || `${import.meta.env.BASE_URL}branding/logo.png`;
  const [failed, setFailed] = useState<string | null>(null);
  if (failed === source) return null;
  return (
    <img
      src={source}
      alt=""
      height={height}
      style={{ display: 'block', maxWidth: 240, marginBottom: 10 }}
      onError={() => setFailed(source)}
      data-testid="brand-logo"
    />
  );
}
