import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useLocation } from 'react-router-dom';
import type { ReactNode } from 'react';
import { authApi } from '@/api/auth';
import { useAuth } from '../useAuth';

vi.mock('@/api/auth', () => ({
  authApi: {
    me: vi.fn(),
    login: vi.fn(),
    googleLogin: vi.fn(),
    register: vi.fn(),
    logout: vi.fn(),
  },
}));

function createWrapper(initialPath: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={[initialPath]}>{children}</MemoryRouter>
      </QueryClientProvider>
    );
  };
}

describe('useAuth', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    vi.mocked(authApi.me).mockResolvedValue({
      id: 'u1',
      email: 'ada@example.com',
      name: 'Ada',
      is_active: true,
      created_at: '2026-01-01T00:00:00Z',
    });
  });

  it('redirects to `/` (All Sessions grid) after email login even when starting on a session URL', async () => {
    vi.mocked(authApi.login).mockResolvedValue({
      access_token: 'tok-email',
      token_type: 'bearer',
    });

    const { result } = renderHook(
      () => ({ auth: useAuth(), location: useLocation() }),
      { wrapper: createWrapper('/sessions/last-opened-123') }
    );

    expect(result.current.location.pathname).toBe('/sessions/last-opened-123');

    await act(async () => {
      await result.current.auth.login({ email: 'ada@example.com', password: 'password123' });
    });

    expect(localStorage.getItem('airw_token')).toBe('tok-email');
    expect(result.current.location.pathname).toBe('/');
  });

  it('redirects to `/` (All Sessions grid) after Google login even when starting on a session URL', async () => {
    vi.mocked(authApi.googleLogin).mockResolvedValue({
      access_token: 'tok-google',
      token_type: 'bearer',
    });

    const { result } = renderHook(
      () => ({ auth: useAuth(), location: useLocation() }),
      { wrapper: createWrapper('/sessions/last-opened-456') }
    );

    expect(result.current.location.pathname).toBe('/sessions/last-opened-456');

    await act(async () => {
      await result.current.auth.googleLogin('google-id-token');
    });

    expect(localStorage.getItem('airw_token')).toBe('tok-google');
    expect(result.current.location.pathname).toBe('/');
  });

  it('stays optimistically authenticated while /auth/me validates a stored token in the background', async () => {
    localStorage.setItem('airw_token', 'stored-jwt');
    let resolveMe!: (user: { id: string; email: string; name: string; is_active: boolean; created_at: string }) => void;
    vi.mocked(authApi.me).mockReturnValue(
      new Promise((resolve) => {
        resolveMe = resolve;
      })
    );

    const { result } = renderHook(() => useAuth(), { wrapper: createWrapper('/sessions/s-123') });

    expect(result.current.isLoading).toBe(true);
    expect(result.current.isAuthenticated).toBe(true);
    expect(result.current.user).toBeUndefined();

    act(() => {
      resolveMe({
        id: 'u1',
        email: 'ada@example.com',
        name: 'Ada',
        is_active: true,
        created_at: '2026-01-01T00:00:00Z',
      });
    });

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.isAuthenticated).toBe(true);
    expect(result.current.user?.name).toBe('Ada');
  });

  it('clears authenticated state if /auth/me rejects a stored token', async () => {
    localStorage.setItem('airw_token', 'expired-jwt');
    vi.mocked(authApi.me).mockRejectedValue(new Error('Unauthorized'));

    const { result } = renderHook(() => useAuth(), { wrapper: createWrapper('/sessions/s-123') });

    expect(result.current.isAuthenticated).toBe(true);
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.isAuthenticated).toBe(false);
    expect(result.current.user).toBeUndefined();
  });
});
