/** Request helper that turns HTTP failures into errors with a code and a hint. */
export async function send(url: string, options: { body?: unknown; key?: string | null; signal?: AbortSignal; name: string; local?: boolean }): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: options.body === undefined ? "GET" : "POST",
      headers: { ...(options.body === undefined ? {} : { "content-type": "application/json" }), ...(options.key ? { authorization: `Bearer ${options.key}` } : {}) },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
    });
  } catch (error) {
    if (options.signal?.aborted) throw fail("cancelled", "Stopped");
    throw fail("connection_failed", `${options.name} could not be reached at ${new URL(url).origin}`, options.local ? `Start ${options.name}, then try again.` : `Check the internet connection. (${(error as Error).message})`);
  }
  if (response.ok) return response;
  const text = await response.text().catch(() => "");
  let detail = text.slice(0, 600);
  try {
    const body = JSON.parse(text) as { error?: { message?: string } | string };
    detail = (typeof body.error === "string" ? body.error : body.error?.message) ?? detail;
  } catch {
    // Not every server answers with JSON.
  }
  if (response.status === 401 || response.status === 403) throw fail("not_authenticated", `${options.name} did not accept the credentials: ${detail}`, "Enter the API key in Settings > AI.");
  if (response.status === 429) throw fail("rate_limited", `${options.name} limits your requests: ${detail}`, "Wait a moment, or check your plan.");
  throw fail("provider_failed", `HTTP ${response.status}: ${detail}`);
}

export function fail(code: string, message: string, hint?: string): Error {
  return Object.assign(new Error(message), { code, hint });
}

/** Lines of a streamed response body. */
export async function* lines(response: Response): AsyncGenerator<string> {
  let rest = "";
  for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
    const parts = (rest + chunk).split(/\r?\n/);
    rest = parts.pop()!;
    yield* parts;
  }
  if (rest) yield rest;
}

export function parseInput(source: string): { input: unknown; invalid?: string } {
  if (!source.trim()) return { input: {} };
  try {
    return { input: JSON.parse(source) };
  } catch (error) {
    return { input: {}, invalid: `${(error as Error).message}: ${source.slice(0, 400)}` };
  }
}
