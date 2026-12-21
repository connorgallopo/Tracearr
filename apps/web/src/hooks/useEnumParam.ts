import { useCallback } from 'react';
import { useSearchParams } from 'react-router';

export interface EnumParam<T extends string> {
  value: T;
  // Method syntax so the narrower overloads stay assignable to the implementation.
  setValue(this: void, next: T): void;
}

interface EnumParamOptions<T extends string> {
  /** Old values still found in links, read as the value they map to. */
  aliases?: Partial<Record<string, T>>;
  /** Leave the parameter out of the URL while it holds the fallback. */
  omitFallback?: boolean;
}

/**
 * One of `options`, held in the URL parameter `name`. A missing or unknown value reads as
 * `fallback`. Changes replace the current history entry.
 */
export function useEnumParam<T extends string>(
  name: string,
  options: readonly [T, ...T[]],
  fallback: T = options[0],
  { aliases, omitFallback = false }: EnumParamOptions<T> = {}
): EnumParam<T> {
  const [searchParams, setSearchParams] = useSearchParams();
  const raw = searchParams.get(name) ?? '';
  const read = aliases?.[raw] ?? raw;
  const value = options.find((option) => option === read) ?? fallback;

  const setValue = useCallback(
    (next: T) => {
      setSearchParams(
        (prev) => {
          const params = new URLSearchParams(prev);
          if (omitFallback && next === fallback) params.delete(name);
          else params.set(name, next);
          return params;
        },
        { replace: true }
      );
    },
    [setSearchParams, name, fallback, omitFallback]
  );

  return { value, setValue };
}
