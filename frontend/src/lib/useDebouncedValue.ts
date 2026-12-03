import { useEffect, useState } from 'react';

/** `value`, once it has stopped changing for `delay` ms: each keystroke resets the wait, so typing sends one request. */
export function useDebouncedValue<T>(value: T, delay: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => setDebounced(value), delay);
    return () => window.clearTimeout(id);
  }, [value, delay]);
  return debounced;
}
