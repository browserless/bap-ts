// A tiny, isomorphic event emitter. Deliberately dependency-free (no Node
// `events`) so the browser bundle stays lean. Typed over an event → payload map
// so `on('console', cb)` infers `cb`'s argument as the console payload.

export type Listener<T> = (payload: T) => void;

/**
 * Minimal typed event emitter backing the puppeteer-style Page event API.
 *
 * The optional `onCountChange` hook fires whenever an event's listener count
 * changes (adds, removes, `once` auto-removal, `removeAllListeners`). Page uses
 * it to lazily open a subscription on the 0→1 transition and close it on 1→0.
 *
 * Listeners are stored in a `Set`, so registering the *same* function twice for
 * an event is deduped to a single registration (one `emit` call, one `off` to
 * remove) — unlike Node's `EventEmitter`, which keeps duplicates. This is
 * intentional: it keeps the 0→1/1→0 count transitions that drive lazy
 * subscriptions unambiguous. Wrap in distinct closures if you need duplicates.
 */
export class EventEmitter<Events> {
  #listeners = new Map<keyof Events, Set<Listener<unknown>>>();

  constructor(
    private readonly onCountChange?: (
      event: keyof Events,
      count: number,
    ) => void,
  ) {}

  on<K extends keyof Events>(event: K, listener: Listener<Events[K]>): this {
    let set = this.#listeners.get(event);
    if (!set) {
      set = new Set();
      this.#listeners.set(event, set);
    }
    set.add(listener as Listener<unknown>);
    this.onCountChange?.(event, set.size);
    return this;
  }

  off<K extends keyof Events>(event: K, listener: Listener<Events[K]>): this {
    const set = this.#listeners.get(event);
    if (!set || !set.delete(listener as Listener<unknown>)) return this;
    if (set.size === 0) this.#listeners.delete(event);
    this.onCountChange?.(event, set.size);
    return this;
  }

  once<K extends keyof Events>(event: K, listener: Listener<Events[K]>): this {
    const wrapper: Listener<Events[K]> = (payload) => {
      this.off(event, wrapper);
      listener(payload);
    };
    return this.on(event, wrapper);
  }

  /** Invoke every listener for `event`. Returns whether any listener ran. */
  emit<K extends keyof Events>(event: K, payload: Events[K]): boolean {
    const set = this.#listeners.get(event);
    if (!set || set.size === 0) return false;
    // Copy first so a listener that removes itself doesn't perturb iteration.
    for (const listener of [...set]) (listener as Listener<Events[K]>)(payload);
    return true;
  }

  listenerCount<K extends keyof Events>(event: K): number {
    return this.#listeners.get(event)?.size ?? 0;
  }

  removeAllListeners<K extends keyof Events>(event?: K): this {
    const events = event ? [event] : [...this.#listeners.keys()];
    for (const e of events) {
      if (this.#listeners.delete(e)) this.onCountChange?.(e, 0);
    }
    return this;
  }
}
