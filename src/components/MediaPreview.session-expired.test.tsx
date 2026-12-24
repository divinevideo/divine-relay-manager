// ABOUTME: When a media file falls back to the API's proxy on the admin UI's own origin
// ABOUTME: and the Access session has expired, the tile says so instead of "Failed to load".
import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { opaqueRedirect } from '@/test/opaqueRedirect';
import { MediaPreview, InlineMediaPreview } from './MediaPreview';

vi.mock('@/hooks/useAdminApi', () => ({
  useApiUrl: () => window.location.origin,
}));

afterEach(() => vi.unstubAllGlobals());

const SHA = 'b'.repeat(64);
const IMG = `https://media.divine.video/${SHA}.png`;

describe.each([
  ['MediaPreview', MediaPreview],
  ['InlineMediaPreview', InlineMediaPreview],
])('%s on the admin UI origin', (_name, Component) => {
  it('says the sign-in expired when the proxy fallback is redirected by Access', async () => {
    const fetchMock = vi.fn(async () => opaqueRedirect());
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<Component content={`look ${IMG}`} tags={[]} showByDefault />);

    fireEvent.error(container.querySelector(`img[src="${IMG}"]`)!);

    expect(await screen.findByText(/sign-in expired/i)).toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      `${window.location.origin}/api/media-proxy/${SHA}`, expect.objectContaining({ redirect: 'manual' }),
    ));
  });
});
