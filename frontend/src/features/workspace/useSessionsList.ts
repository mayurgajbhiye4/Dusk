import { useMemo } from 'react';
import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import {
  sessionsApi,
  type Session,
  type SessionSortKey,
  type SessionStatusFilter,
} from '@/api/sessions';

const SESSIONS_PAGE_SIZE = 20;

export interface SessionsFilter {
  status?: SessionStatusFilter;
  sort?: SessionSortKey;
}

export interface SessionsList {
  sessions: Session[];
  isLoading: boolean;
  isError: boolean;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  fetchNextPage: () => void;
  refetch: () => void;
}

/** The signed-in user's sessions, a page at a time, optionally filtered and sorted on the server. */
export function useSessionsList(enabled: boolean, filter?: SessionsFilter): SessionsList {
  const status = filter?.status && filter.status !== 'all' ? filter.status : undefined;
  const sort = filter?.sort && filter.sort !== 'last_activity' ? filter.sort : undefined;
  const isFiltered = Boolean(status || sort);

  const query = useInfiniteQuery({
    queryKey: isFiltered ? (['sessions', { status, sort }] as const) : (['sessions'] as const),
    queryFn: ({ pageParam = 0 }) =>
      sessionsApi.listSessions({
        skip: pageParam,
        limit: SESSIONS_PAGE_SIZE,
        ...(status ? { status } : {}),
        ...(sort ? { sort } : {}),
      }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) =>
      !lastPage || lastPage.length < SESSIONS_PAGE_SIZE ? undefined : allPages.length * SESSIONS_PAGE_SIZE,
    enabled,
    placeholderData: isFiltered ? keepPreviousData : undefined,
  });

  const sessions = useMemo(() => query.data?.pages.flat() ?? [], [query.data]);

  return {
    sessions,
    isLoading: enabled && query.isLoading,
    isError: query.isError,
    hasNextPage: Boolean(query.hasNextPage),
    isFetchingNextPage: query.isFetchingNextPage,
    fetchNextPage: () => void query.fetchNextPage(),
    refetch: () => void query.refetch(),
  };
}
