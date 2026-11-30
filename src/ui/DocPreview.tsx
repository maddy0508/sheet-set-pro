import { useState, type ReactNode } from 'react';

const STEPS = [1, 1.25, 1.5, 2, 2.5, 3];

/**
 * The document preview on a phone is narrower than the page it describes, so the page is fitted
 * at 100% and can be magnified for detail. CSS `zoom` is used rather than a transform: it grows
 * the layout with the type, so a magnified page still scrolls to its real height instead of
 * being clipped at the fold.
 */
export function DocPreview({ children }: { children: ReactNode }) {
  const [zoom, setZoom] = useState(1);
  const step = (direction: 1 | -1) => {
    const index = STEPS.indexOf(zoom);
    const next = index === -1 ? 1 : Math.min(STEPS.length - 1, Math.max(0, index + direction));
    setZoom(STEPS[next]);
  };
  const canZoomOut = zoom > STEPS[0];
  const canZoomIn = zoom < STEPS[STEPS.length - 1];

  return (
    <div className="doc-viewport-wrap">
      <div className="doc-toolbar" role="toolbar" aria-label="Document zoom">
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => step(-1)} disabled={!canZoomOut} aria-label="Zoom out">
          −
        </button>
        <span className="doc-zoom-value" aria-live="polite">
          {Math.round(zoom * 100)}%
        </span>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => step(1)} disabled={!canZoomIn} aria-label="Zoom in">
          +
        </button>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setZoom(1)} disabled={zoom === 1}>
          Fit
        </button>
      </div>
      <div className="doc-viewport">
        <div className="doc-scale" style={{ zoom }}>
          {children}
        </div>
      </div>
    </div>
  );
}
