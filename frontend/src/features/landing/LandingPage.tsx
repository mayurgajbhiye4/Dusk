import { useCallback, useEffect } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import UnifiedWorkspace from '@/features/workspace/UnifiedWorkspace';
import { useAuth } from '@/features/auth/useAuth';
import { openAuthDialog } from '@/features/auth/authEvents';
import MarketingPage from '@/features/marketing/MarketingPage';

/**
 * `/`, `/new`, and `/sessions/:sessionId`. Signed in, the research home:
 * - `/`: All Sessions homescreen (SessionsBrowser)
 * - `/new`: blank 3-panel workspace ready for a new conversation
 * - `/sessions/:sessionId`: 3-panel workspace with that session open
 * Signed out, the product pitch.
 */
export default function LandingPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const { sessionId: routeSessionId } = useParams<{ sessionId?: string }>();
  const queryClient = useQueryClient();
  const { isAuthenticated } = useAuth();

  const activeSessionId = routeSessionId ?? null;
  const isHome = !activeSessionId && location.pathname !== '/new';

  const openSession = useCallback(
    (session: { id: string; title: string }) => {
      const target = `/sessions/${session.id}`;
      if (location.pathname === target) return;
      // Replace `/new` so browser Back returns to the homescreen or previous session instead of an empty `/new`
      void navigate(target, { replace: location.pathname === '/new' });
    },
    [location.pathname, navigate]
  );

  const openBrowser = useCallback(() => {
    if (location.pathname !== '/') void navigate('/');
  }, [location.pathname, navigate]);

  // A new conversation has no session yet; the copilot creates one with the first message
  const newResearch = useCallback(() => {
    if (location.pathname !== '/new') void navigate('/new');
  }, [location.pathname, navigate]);

  const handleSessionDeleted = useCallback(
    (sessionId: string) => {
      void queryClient.invalidateQueries({ queryKey: ['sessions'] });
      if (sessionId === activeSessionId) void navigate('/');
    },
    [activeSessionId, navigate, queryClient]
  );

  // ⌘N or ⌘T: new research. Searching is the top bar's Search, which has no shortcut.
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      const tag = document.activeElement?.tagName?.toLowerCase();
      const isInput = tag === 'input' || tag === 'textarea';
      if (isAuthenticated && (e.metaKey || e.ctrlKey) && (e.key.toLowerCase() === 't' || e.key.toLowerCase() === 'n') && !isInput) {
        e.preventDefault();
        newResearch();
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [isAuthenticated, newResearch]);

  return (
    <TooltipProvider delayDuration={150}>
      <div className="relative w-full h-dvh max-h-dvh overflow-hidden bg-transparent text-[var(--text-primary)] flex flex-col transition-colors">
        {isAuthenticated ? (
          <UnifiedWorkspace
            sessionId={activeSessionId}
            isHome={isHome}
            onOpenSession={openSession}
            onOpenBrowser={openBrowser}
            onNewConversation={newResearch}
            onSessionDeleted={handleSessionDeleted}
          />
        ) : (
          /* ── The product pitch for visitors ── */
          <MarketingPage onStart={openAuthDialog} />
        )}
      </div>
    </TooltipProvider>
  );
}
