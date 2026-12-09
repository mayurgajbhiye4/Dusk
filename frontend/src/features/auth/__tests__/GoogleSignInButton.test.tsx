import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import GoogleSignInButton from '../GoogleSignInButton';
import { prefetchGoogleAuth, writeCachedGoogleConfig } from '../googleAuth';
import { authApi } from '@/api/auth';

vi.mock('@/api/auth', () => ({
  authApi: { googleConfig: vi.fn() },
}));

function renderButton(onCredential = vi.fn()) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <GoogleSignInButton onCredential={onCredential} />
    </QueryClientProvider>
  );
}

describe('GoogleSignInButton', () => {
  beforeEach(() => {
    localStorage.clear();
    const initialize = vi.fn();
    const renderGoogleButton = vi.fn();
    window.google = { accounts: { id: { initialize, renderButton: renderGoogleButton } } };
  });

  afterEach(() => {
    delete window.google;
    vi.clearAllMocks();
  });

  it('renders nothing when Google sign-in is not configured', async () => {
    vi.mocked(authApi.googleConfig).mockResolvedValue({ enabled: false, client_id: null });
    const { container } = renderButton();
    await waitFor(() => expect(authApi.googleConfig).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it('initializes GIS and forwards the credential', async () => {
    vi.mocked(authApi.googleConfig).mockResolvedValue({ enabled: true, client_id: 'abc.apps.googleusercontent.com' });
    const onCredential = vi.fn();
    renderButton(onCredential);

    expect(await screen.findByText(/or/i)).toBeInTheDocument();
    const gis = window.google!.accounts.id;
    await waitFor(() => expect(gis.renderButton).toHaveBeenCalled());

    const [config] = vi.mocked(gis.initialize).mock.calls[0]!;
    expect(config.client_id).toBe('abc.apps.googleusercontent.com');
    config.callback({ credential: 'id-token' });
    expect(onCredential).toHaveBeenCalledWith('id-token');

    // Pill-shaped, and the dark variant to match the default dark theme
    const [, options] = vi.mocked(gis.renderButton).mock.calls[0]!;
    expect(options).toMatchObject({ shape: 'pill', theme: 'filled_black' });
  });

  it('renders immediately from cached config while backend request is pending', async () => {
    writeCachedGoogleConfig({ enabled: true, client_id: 'cached.apps.googleusercontent.com' });
    // Simulate a slow Cloud Run cold start that hasn't resolved yet
    vi.mocked(authApi.googleConfig).mockReturnValue(new Promise(() => {}));

    renderButton();

    expect(screen.getByText(/or/i)).toBeInTheDocument();
    const gis = window.google!.accounts.id;
    await waitFor(() => expect(gis.initialize).toHaveBeenCalled());
    expect(vi.mocked(gis.initialize).mock.calls[0]![0].client_id).toBe('cached.apps.googleusercontent.com');
    expect(authApi.googleConfig).toHaveBeenCalledTimes(1);
  });

  it('prefetches config before the button mounts', async () => {
    vi.mocked(authApi.googleConfig).mockResolvedValue({
      enabled: true,
      client_id: 'prefetched.apps.googleusercontent.com',
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    prefetchGoogleAuth(queryClient);

    await waitFor(() => expect(authApi.googleConfig).toHaveBeenCalledTimes(1));

    render(
      <QueryClientProvider client={queryClient}>
        <GoogleSignInButton onCredential={vi.fn()} />
      </QueryClientProvider>
    );

    expect(screen.getByText(/or/i)).toBeInTheDocument();
    // Should reuse the prefetched query result without refetching
    expect(authApi.googleConfig).toHaveBeenCalledTimes(1);
  });
});
