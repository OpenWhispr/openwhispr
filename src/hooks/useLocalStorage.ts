import { useCallback, useEffect, useRef, useState } from "react";

function readStoredValue<T>(key: string, defaultValue: T, deserialize: (value: string) => T): T {
  try {
    const item = localStorage.getItem(key);
    return item === null ? defaultValue : deserialize(item);
  } catch {
    // An unreadable preference keeps its fallback without overwriting storage.
    return defaultValue;
  }
}

export function useLocalStorage<T>(
  key: string,
  defaultValue: T,
  options?: {
    serialize?: (value: T) => string;
    deserialize?: (value: string) => T;
  }
) {
  const serialize = options?.serialize || JSON.stringify;
  const deserialize = options?.deserialize || JSON.parse;

  const [state, setState] = useState<{ key: string; value: T }>(() => ({
    key,
    value: readStoredValue(key, defaultValue, deserialize),
  }));

  const isKeyChange = state.key !== key;
  const value = isKeyChange ? readStoredValue(key, defaultValue, deserialize) : state.value;

  // Callers put these setters in Effect dependency arrays (e.g. usePermissions.ts),
  // so their identity must stay stable across renders while still reading the latest
  // value, serializer, and default via refs.
  const current = useRef(value);
  const serializeRef = useRef(serialize);
  const defaultValueRef = useRef(defaultValue);
  serializeRef.current = serialize;
  defaultValueRef.current = defaultValue;

  const activeKeyRef = useRef(key);
  const mutatedKeyRef = useRef<string | null>(null);
  if (activeKeyRef.current !== key) {
    activeKeyRef.current = key;
    current.current = value;
    mutatedKeyRef.current = null;
  }

  // Direct preference readers need missing defaults, but an abandoned render must not write them.
  useEffect(() => {
    if (state.key !== key) {
      setState({ key, value: current.current });
    }
    if (mutatedKeyRef.current === key) return;
    try {
      // Another committed owner/action may already have supplied the value.
      if (localStorage.getItem(key) === null) {
        localStorage.setItem(key, serializeRef.current(defaultValueRef.current));
      }
    } catch {
      // Default persistence is best effort, as before.
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const setValue = useCallback(
    (next: T | ((prevState: T) => T)) => {
      try {
        const valueToStore = next instanceof Function ? next(current.current) : next;
        localStorage.setItem(key, serializeRef.current(valueToStore));
        mutatedKeyRef.current = key;
        current.current = valueToStore;
        setState({ key, value: valueToStore });
      } catch (error) {
        console.error(`Error setting localStorage key "${key}":`, error);
      }
    },
    [key]
  );

  const remove = useCallback(() => {
    try {
      localStorage.removeItem(key);
      mutatedKeyRef.current = key;
      const fallback = defaultValueRef.current;
      current.current = fallback;
      setState({ key, value: fallback });
    } catch (error) {
      console.error(`Error removing localStorage key "${key}":`, error);
    }
  }, [key]);

  return [value, setValue, remove] as const;
}
