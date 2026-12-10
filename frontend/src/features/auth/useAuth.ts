import { useCallback } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { authApi } from '@/api/auth';

export function useAuth() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const token = localStorage.getItem('airw_token');

  const { data: user, isLoading } = useQuery({
    queryKey: ['auth', 'me'],
    queryFn: authApi.me,
    enabled: !!token,
    retry: false, // Don't retry on 401s
  });

  // After signing in, always land on `/` (All Sessions grid) instead of staying on a previously opened session URL.
  const handleAuthSuccess = (data: { access_token: string }) => {
    localStorage.setItem('airw_token', data.access_token);
    queryClient.removeQueries({
      predicate: (query) => !(query.queryKey[0] === 'auth' && query.queryKey[1] === 'google-config'),
    });
    void navigate('/', { replace: true });
    void queryClient.invalidateQueries({ queryKey: ['auth', 'me'] });
  };

  const loginMutation = useMutation({
    mutationFn: authApi.login,
    onSuccess: handleAuthSuccess,
  });

  const googleLoginMutation = useMutation({
    mutationFn: authApi.googleLogin,
    onSuccess: handleAuthSuccess,
  });

  // Registering returns the new user, not a token; the auth dialog logs in with the same details next
  const registerMutation = useMutation({
    mutationFn: authApi.register,
  });

  const logoutMutation = useMutation({
    mutationFn: authApi.logout,
    onSettled: () => {
      localStorage.removeItem('airw_token');
      queryClient.removeQueries({
        predicate: (query) => !(query.queryKey[0] === 'auth' && query.queryKey[1] === 'google-config'),
      });
      queryClient.setQueryData(['auth', 'me'], null);
      void navigate('/');
    },
  });

  const resetLogin = loginMutation.reset;
  const resetGoogleLogin = googleLoginMutation.reset;
  const resetRegister = registerMutation.reset;
  const resetErrors = useCallback(() => {
    resetLogin();
    resetGoogleLogin();
    resetRegister();
  }, [resetLogin, resetGoogleLogin, resetRegister]);

  const isAuthPending = isLoading && !!token;

  return {
    user,
    isLoading: isAuthPending,
    // Treat a stored token as optimistically authenticated while /auth/me validates in the background
    // so refreshing /sessions/:id mounts the workspace immediately and fires session queries in parallel.
    // If the token is invalid (401), apiClient clears it and isAuthPending becomes false.
    isAuthenticated: !!user || isAuthPending,
    login: loginMutation.mutateAsync,
    isLoggingIn: loginMutation.isPending,
    loginError: loginMutation.error,
    googleLogin: googleLoginMutation.mutateAsync,
    isGoogleLoggingIn: googleLoginMutation.isPending,
    googleLoginError: googleLoginMutation.error,
    register: registerMutation.mutateAsync,
    isRegistering: registerMutation.isPending,
    registerError: registerMutation.error,
    resetErrors,
    logout: logoutMutation.mutate,
  };
}
