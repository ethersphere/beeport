import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * An on/off setting with a value (custom node + URL, custom RPC + URL, custom
 * slippage + percent), kept in localStorage so it survives page loads — the
 * storage-card "Top Up" button, for one, does a full page load.
 *
 * Only an enabled option stores its value. When the option is off, the app
 * uses `defaultValue`, so a changed default (a new gateway URL) still reaches
 * users who never turned the option on.
 *
 * The saved value is read in an effect, not in the state initializer, so the
 * first client render matches the server render.
 */
export function useSavedOption<T>(
  storageKey: string,
  defaultValue: T,
  isValid: (value: unknown) => value is T
) {
  const [enabled, setEnabledState] = useState(false);
  const [value, setValueState] = useState<T>(defaultValue);
  const enabledRef = useRef(false);
  const valueRef = useRef<T>(defaultValue);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(storageKey);
      if (!raw) return;
      const saved = JSON.parse(raw) as { enabled?: unknown; value?: unknown };
      if (saved?.enabled === true && isValid(saved.value)) {
        enabledRef.current = true;
        valueRef.current = saved.value;
        setEnabledState(true);
        setValueState(saved.value);
      }
    } catch {
      // storage unavailable or corrupt: keep the defaults
    }
    // Read once on mount; the key and validator are constants at call sites.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const save = useCallback(() => {
    try {
      localStorage.setItem(
        storageKey,
        JSON.stringify(
          enabledRef.current ? { enabled: true, value: valueRef.current } : { enabled: false }
        )
      );
    } catch {
      // not persisted; applies for this visit
    }
  }, [storageKey]);

  const setEnabled = useCallback(
    (next: boolean) => {
      enabledRef.current = next;
      setEnabledState(next);
      save();
    },
    [save]
  );

  const setValue = useCallback(
    (next: T) => {
      valueRef.current = next;
      setValueState(next);
      save();
    },
    [save]
  );

  return { enabled, setEnabled, value, setValue };
}

export const isString = (v: unknown): v is string => typeof v === 'string';
export const isFiniteNumber = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v);
