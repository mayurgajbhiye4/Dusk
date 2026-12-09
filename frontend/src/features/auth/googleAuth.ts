import type { QueryClient } from '@tanstack/react-query';
import { authApi, type GoogleAuthConfig } from '@/api/auth';
import { API_BASE_URL } from '@/api/client';

export const GOOGLE_CONFIG_QUERY_KEY = ['auth', 'google-config'] as const;

const GIS_SRC = 'https://accounts.google.com/gsi/client';
const STORAGE_KEY = `airw_google_auth_config:${API_BASE_URL}`;

export interface GoogleCredentialResponse {
  credential: string;
}

export interface GoogleAccountsId {
  initialize: (config: {
    client_id: string;
    callback: (response: GoogleCredentialResponse) => void;
    ux_mode?: 'popup' | 'redirect';
    context?: 'signin' | 'signup' | 'use';
  }) => void;
  renderButton: (parent: HTMLElement, options: Record<string, unknown>) => void;
}

declare global {
  interface Window {
    google?: { accounts: { id: GoogleAccountsId } };
  }
}

let gisScriptPromise: Promise<void> | null = null;

export function loadGisScript(): Promise<void> {
  if (typeof window === 'undefined') return Promise.resolve();
  if (window.google?.accounts?.id) return Promise.resolve();
  gisScriptPromise ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = GIS_SRC;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => {
      script.remove();
      gisScriptPromise = null; // allow a retry on next mount
      reject(new Error('Failed to load Google Identity Services'));
    };
    document.head.appendChild(script);
  });
  return gisScriptPromise;
}

export function getEnvGoogleClientId(): string | null {
  const value = import.meta.env.VITE_GOOGLE_CLIENT_ID?.trim();
  return value ? value : null;
}

export function readCachedGoogleConfig(): GoogleAuthConfig | undefined {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as GoogleAuthConfig).enabled === 'boolean' &&
      ((parsed as GoogleAuthConfig).client_id === null ||
        typeof (parsed as GoogleAuthConfig).client_id === 'string')
    ) {
      return parsed as GoogleAuthConfig;
    }
  } catch {
    // Ignore storage access or malformed JSON errors
  }
  return undefined;
}

export function writeCachedGoogleConfig(config: GoogleAuthConfig): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Ignore quota or private-mode storage errors
  }
}

async function fetchAndCacheGoogleConfig(): Promise<GoogleAuthConfig> {
  const config = await authApi.googleConfig();
  writeCachedGoogleConfig(config);
  if (config.enabled && config.client_id) {
    // Start loading Google Identity Services as soon as we know sign-in is enabled
    // so the script is ready before the user opens the auth dialog.
    void loadGisScript().catch(() => {});
  }
  return config;
}

export function googleConfigQueryOptions() {
  const envClientId = getEnvGoogleClientId();
  if (envClientId) {
    const envConfig: GoogleAuthConfig = { enabled: true, client_id: envClientId };
    return {
      queryKey: GOOGLE_CONFIG_QUERY_KEY,
      queryFn: () => Promise.resolve(envConfig),
      initialData: envConfig,
      staleTime: Infinity,
    };
  }

  return {
    queryKey: GOOGLE_CONFIG_QUERY_KEY,
    queryFn: fetchAndCacheGoogleConfig,
    placeholderData: readCachedGoogleConfig,
    staleTime: Infinity,
  };
}

/**
 * Warms the Google auth config (and Cloud Run backend on hosted envs) plus the
 * Google Identity Services script before the user opens the sign-in dialog.
 */
export function prefetchGoogleAuth(queryClient: QueryClient): void {
  const envClientId = getEnvGoogleClientId();
  if (envClientId) {
    void loadGisScript().catch(() => {});
    return;
  }

  const cached = readCachedGoogleConfig();
  if (cached?.enabled && cached.client_id) {
    void loadGisScript().catch(() => {});
  }

  void queryClient.prefetchQuery({
    queryKey: GOOGLE_CONFIG_QUERY_KEY,
    queryFn: fetchAndCacheGoogleConfig,
    staleTime: Infinity,
  });
}
