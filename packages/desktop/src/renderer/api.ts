import type { ApiMethod, ApiParams, ApiResult, CommonEvent } from "@common/core";
import { useCallback, useEffect, useRef, useState } from "react";
import type {} from "../shared.ts";

export class ApiError extends Error {
  code: string;
  hint?: string;
  constructor(error: { code: string; message: string; hint?: string }) {
    super(error.message);
    this.code = error.code;
    this.hint = error.hint;
  }
}

type Args<M extends ApiMethod> = undefined extends ApiParams<M> ? [params?: object] : [params: ApiParams<M>];

/** Calls the core service. Every method and its types come from packages/core/src/api.ts. */
export async function api<M extends ApiMethod>(method: M, ...[params]: Args<M>): Promise<ApiResult<M>> {
  const answer = await window.common.request(method, params ?? {});
  if (!answer.ok) throw new ApiError(answer.error);
  return answer.result as ApiResult<M>;
}

const listeners = new Set<(event: CommonEvent) => void>();
window.common.onEvent((event) => {
  for (const listener of listeners) listener(event as CommonEvent);
});

export function onEvent(listener: (event: CommonEvent) => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export interface Query<T> {
  data: T | undefined;
  error: ApiError | null;
  loading: boolean;
  reload(): Promise<void>;
}

/**
 * Loads data and loads it again when one of the events happens. Events are matched by prefix.
 * Pass null as params to wait.
 */
export function useQuery<M extends ApiMethod>(method: M, params: object | null, events: string[] = []): Query<ApiResult<M>> {
  const [state, setState] = useState<{ data?: ApiResult<M>; error: ApiError | null; loading: boolean }>({ error: null, loading: params !== null });
  const key = JSON.stringify(params);
  const latest = useRef(0);
  const reload = useCallback(async () => {
    const parsed = JSON.parse(key) as object | null;
    if (!parsed) return;
    const request = ++latest.current;
    setState((old) => ({ ...old, loading: true }));
    try {
      const data = await (api as (method: string, params: object) => Promise<ApiResult<M>>)(method, parsed);
      if (request === latest.current) setState({ data, error: null, loading: false });
    } catch (error) {
      if (request === latest.current) setState((old) => ({ data: old.data, error: error as ApiError, loading: false }));
    }
  }, [method, key]);
  const watched = events.join("|");
  useEffect(() => {
    void reload();
    if (!watched) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = onEvent(({ type }) => {
      if (!watched.split("|").some((prefix) => type.startsWith(prefix))) return;
      // Several events in a row lead to one request.
      clearTimeout(timer);
      timer = setTimeout(() => void reload(), 80);
    });
    return () => {
      clearTimeout(timer);
      stop();
    };
  }, [reload, watched]);
  return { data: state.data, error: state.error, loading: state.loading, reload };
}
