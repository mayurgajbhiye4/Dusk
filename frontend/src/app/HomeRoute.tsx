import LandingPage from '@/features/landing/LandingPage';

/**
 * `/` and `/sessions/:sessionId`: the research home, for visitors and signed-in users alike.
 * Does not block on `/auth/me`: when a token is stored, `useAuth` stays optimistically authenticated
 * while validating in the background so the workspace mounts and fetches session data in parallel.
 */
export default function HomeRoute() {
  return <LandingPage />;
}
