import { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import RateLimitPopup from '@/components/ui/RateLimitPopup';
import { TooltipProvider } from '@/components/ui/tooltip';
import { getHttpStatus } from '@/lib/apiError';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      retry: (failureCount, error) => getHttpStatus(error) !== 401 && failureCount < 1,
      refetchOnWindowFocus: false,
    },
  },
});

interface AppProvidersProps {
  children: ReactNode;
}

export default function AppProviders({ children }: Readonly<AppProvidersProps>) {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider delayDuration={150}>
        {children}
        <RateLimitPopup />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

