import { useEffect } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import UnifiedWorkspace from '@/features/workspace/UnifiedWorkspace';
import { useSessionsList } from '@/features/workspace/useSessionsList';
import { useAuth } from '@/features/auth/useAuth';
import { openAuthDialog } from '@/features/auth/authEvents';
import MarketingPage from '@/features/marketing/MarketingPage';

/**
 * `/` and `/sessions/:sessionId`. Signed in, the research home: sessions, knowledge map, sources and copilot on one
 * screen (UnifiedWorkspace), with the session in the URL open. Signed out, the product pitch.
 */
export default function LandingPage() {
  const navigate = useNavigate();
  const { sessionId: routeSessionId } = useParams<{ sessionId?: string }>();
  const queryClient = useQueryClient();
  const { isAuthenticated } = useAuth();

  const sessionsList = useSessionsList(isAuthenticated);
  const activeSessionId = routeSessionId ?? null;

  const openSession = (session: { id: string; title: string }) => {
    void navigate(`/sessions/${session.id}`);
  };

  // A new conversation has no session yet; the copilot creates one with the first message
  const newResearch = () => {
    if (window.location.pathname !== '/') void navigate('/');
  };

  const handleSessionDeleted = (sessionId: string) => {
    void queryClient.invalidateQueries({ queryKey: ['sessions'] });
    if (sessionId === activeSessionId) void navigate('/');
  };

  // ⌘N or ⌘T: new research. No dependency array: newResearch is recreated each render, so re-binding every render
  // keeps it fresh (cheap, one listener). Searching is the top bar's Search, which has no shortcut.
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
  });

  return (
    <TooltipProvider delayDuration={150}>
      <div className="relative w-screen h-screen max-h-screen overflow-hidden bg-transparent text-[var(--text-primary)] flex flex-col transition-colors">
        {isAuthenticated ? (
          <UnifiedWorkspace
            sessionId={activeSessionId}
            sessionsList={sessionsList}
            onOpenSession={openSession}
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
