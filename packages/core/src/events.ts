/** Everything that happens in Common is an event. Panels, plugins and API clients receive the same stream. */
export interface CommonEvent {
  type: string;
  time: string;
  payload: unknown;
}

export type EventListener = (event: CommonEvent) => void;

export class EventBus {
  #listeners = new Map<EventListener, string[]>();

  /** Patterns are exact types or prefixes that end in "*". */
  on(patterns: string | string[], listener: EventListener): () => void {
    this.#listeners.set(listener, typeof patterns === "string" ? [patterns] : patterns);
    return () => void this.#listeners.delete(listener);
  }

  emit(type: string, payload: unknown = null): void {
    const event: CommonEvent = { type, time: new Date().toISOString(), payload };
    for (const [listener, patterns] of this.#listeners) {
      if (!patterns.some((pattern) => (pattern.endsWith("*") ? type.startsWith(pattern.slice(0, -1)) : pattern === type))) continue;
      try {
        listener(event);
      } catch (error) {
        // One broken listener must not stop the others.
        process.stderr.write(`Event listener failed on ${type}: ${error instanceof Error ? error.stack : String(error)}\n`);
      }
    }
  }
}
