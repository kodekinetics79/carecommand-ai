import { useEffect, useRef, useState } from 'react';
import { apiRequest } from '../lib/api';

const EMPTY_ROWS: never[] = [];

export function useApiResource<TApi, TView extends { id: string }>(
  path: string,
  fallback: TView[],
  mapRow: (row: TApi) => TView,
) {
  const fallbackRef = useRef(fallback);
  // Lazy initializer: reads the prop once on mount (refs must not be read
  // during render; the ref is only for the async catch below).
  const [data, setData] = useState<TView[]>(() => fallback ?? EMPTY_ROWS);
  const [source, setSource] = useState<'live' | 'offline'>('offline');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [metadata, setMetadata] = useState<Record<string, unknown> | null>(null);
  const [reloadIndex, setReloadIndex] = useState(0);

  useEffect(() => {
    let active = true;
    apiRequest<TApi[] | { data: TApi[] }>(path)
      .then(response => {
        const rows = Array.isArray(response) ? response : response.data;
        if (!active) return;
        // Always show live data once it loads, even when empty — never merge mock in.
        setData(rows.map(mapRow));
        setSource('live');
        setMetadata(Array.isArray(response)
          ? null
          : Object.fromEntries(Object.entries(response as Record<string, unknown>).filter(([key]) => key !== 'data')));
      })
      .catch(() => {
        if (!active) return;
        setData(fallbackRef.current ?? EMPTY_ROWS);
        setSource('offline');
        setError('Unable to load live data');
        setMetadata(null);
      })
      .finally(() => {
        if (!active) return;
        setLoading(false);
      });
    return () => { active = false; };
  }, [mapRow, path, reloadIndex]);

  return {
    data,
    source,
    loading,
    error,
    metadata,
    reload: () => {
      setLoading(true);
      setError(null);
      setReloadIndex(current => current + 1);
    },
  };
}
