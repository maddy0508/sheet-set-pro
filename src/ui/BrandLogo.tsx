import { useState } from 'react';

/**
 * The business logo on a customer-facing document. It renders from the asset shipped with the
 * app and disappears if that asset is missing, so a document is never broken by a missing file.
 */
export function BrandLogo({ height = 40 }: { height?: number }) {
  const [missing, setMissing] = useState(false);
  if (missing) return null;
  return (
    <img
      src={`${import.meta.env.BASE_URL}branding/logo.png`}
      alt=""
      height={height}
      style={{ display: 'block', maxWidth: 240, marginBottom: 10 }}
      onError={() => setMissing(true)}
      data-testid="brand-logo"
    />
  );
}
