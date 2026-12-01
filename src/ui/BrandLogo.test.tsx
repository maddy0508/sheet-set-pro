// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { BrandLogo } from './BrandLogo';

afterEach(cleanup);

describe('the logo on a document', () => {
  it('shows the logo captured with the document', () => {
    render(<BrandLogo src="data:image/png;base64,AAAA" />);
    const img = screen.getByTestId('brand-logo') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('data:image/png;base64,AAAA');
  });

  it('falls back to the asset shipped with the app when the document has none', () => {
    render(<BrandLogo src={null} />);
    const img = screen.getByTestId('brand-logo') as HTMLImageElement;
    expect(img.getAttribute('src')).toContain('branding/logo.png');
  });

  it('disappears instead of leaving a broken frame when the image cannot load', () => {
    render(<BrandLogo src="data:image/png;base64,AAAA" />);
    fireEvent.error(screen.getByTestId('brand-logo'));
    expect(screen.queryByTestId('brand-logo')).toBeNull();
  });
});
