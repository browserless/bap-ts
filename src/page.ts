import { ConnectionError, TimeoutError } from './errors.js';
import { EventEmitter, type Listener } from './emitter.js';
import { readTextFile } from '#platform';
import { ElementHandle, selectorExpression } from './element-handle.js';
import { buildOperation, selectionFor } from './graphql/builder.js';
import { ARG_TYPES } from './graphql/mutations.js';
import { SUBSCRIPTIONS } from './graphql/subscriptions.js';
import { PageGenerated } from './page-generated.js';
import {
  OPERATION_TIMEOUT_CUSHION_MS,
  SERVER_OPERATION_TIMEOUT_MS,
  TIMER_MAX_MS,
  Transport,
} from './transport.js';
import type {
  EvaluateOptions,
  AddScriptTagOptions,
  AddStyleTagOptions,
  GotoOptions,
  ClickOptions,
  QuerySelectorOptions,
  ResponseFilterOptions,
  SendOptions,
  WaitForFunctionOptions,
  WaitForEventOptions,
  WaitForRequestOptions,
  WaitForResponseOptions,
} from './types/options.js';
import type { PageEventMap } from './types/events.js';
import type { CookieInput, HeaderInput } from './types/inputs.js';
import type {
  LiveURLCompleteEvent,
  LiveURLResponse,
  CookieResponse,
  AddScriptTagResponse,
  AddStyleTagResponse,
  EvaluateResponse,
  QuerySelectorResponse,
  HTTPResponse,
  ClickResponse,
  HTTPHeadersResponse,
  ResponseResponse,
  SelectResponse,
  WaitForRequestResponse,
  WaitForResponseResponse,
  WaitForFunction,
  WaitForEvent,
} from './types/responses.js';

/**
 * Page events surfaced through the puppeteer-style emitter. The schema-derived
 * {@link PageEventMap} entries (`console`/`request`/`response`) each open a
 * GraphQL subscription lazily; `error` is emitted if opening or streaming one
 * fails (it never throws, matching puppeteer's non-fatal emitter errors).
 * `message` carries every raw frame the transport receives — including
 * server-pushed frames with no matching operation (e.g. data over a custom
 * {@link ConnectionTransport}); it is not subscription-backed.
 */
export type PageEvents = PageEventMap & { error: Error; message: string };

/**
 * The Page client. Almost every method is generated into {@link PageGenerated}
 * by `npm run codegen` straight from the GraphQL schema. This class provides
 * the concrete `execute` the base depends on, plus the few methods whose
 * ergonomic (puppeteer-compatible) signatures can't be expressed declaratively:
 * varargs, `string | Options` unions, function serialization, and Record→input
 * transforms. These override the generated versions via subclassing.
 */
/** A raw-frame listener registered via {@link Page.on}/{@link Page.subscribe}. */
export type MessageListener = (message: string) => void;

type LiveHandoff = {
  id?: string;
  settled: boolean;
  waiters: number;
  early: Map<string, LiveURLCompleteEvent>;
  rejected: boolean;
  promise: Promise<LiveURLCompleteEvent>;
  resolve: (event: LiveURLCompleteEvent) => void;
  reject: (error: Error) => void;
};

function liveHandoff(): LiveHandoff {
  let resolve!: LiveHandoff['resolve'];
  let reject!: LiveHandoff['reject'];
  const promise = new Promise<LiveURLCompleteEvent>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  // A handoff may end before its caller starts waiting.
  void promise.catch(() => {});
  const state: LiveHandoff = {
    settled: false,
    waiters: 0,
    early: new Map(),
    rejected: false,
    promise,
    resolve(event) {
      if (!state.settled) {
        state.settled = true;
        resolve(event);
      }
    },
    reject(error) {
      if (!state.settled) {
        state.settled = true;
        state.rejected = true;
        reject(error);
      }
    },
  };
  return state;
}

export class Page extends PageGenerated {
  #live?: LiveHandoff;
  #previousLive: LiveHandoff[] = [];
  #minting = false;
  #sessionTimeout?: number;

  private _closed = false;

  /** Puppeteer-style event bus. Its count-change hook drives lazy subscriptions. */
  #events = new EventEmitter<PageEvents>((event, count) =>
    this.#onListenerCountChange(event, count),
  );
  /** Active event → its unsubscribe function. Presence means "streaming". */
  #unsubscribe = new Map<string, () => void>();
  /** Events whose subscription start is in flight (connect + subscribe). */
  #starting = new Map<string, Promise<void>>();
  /** Detaches the raw-frame bridge from the transport on close. */
  #unsubscribeTransport: () => void;

  constructor(private readonly transport: Transport) {
    super();
    // Bridge every raw transport frame onto the `message` event channel.
    this.#unsubscribeTransport = this.transport.onMessage((message) =>
      this.#events.emit('message', message),
    );
  }

  get closed(): boolean {
    // Delegate to the transport so an out-of-band close (server disconnect →
    // Transport socket close) is reflected here, not just an explicit close().
    return this._closed || this.transport.closed;
  }

  // --- Events (puppeteer-style) ---

  /** Sugar for {@link Page.on}('message', …) that returns an unsubscribe fn. */
  subscribe(listener: MessageListener): () => void {
    this.#events.on('message', listener);
    return () => this.#events.off('message', listener);
  }

  /**
   * Register a listener for a page event. Attaching the first listener for a
   * subscription-backed event (`console`, `request`, `response`) lazily opens
   * the underlying stream; see {@link PageEvents}.
   */
  on<K extends keyof PageEvents>(
    event: K,
    listener: Listener<PageEvents[K]>,
  ): this {
    this.#events.on(event, listener);
    return this;
  }

  /** Register a one-shot listener, auto-removed after it fires once. */
  once<K extends keyof PageEvents>(
    event: K,
    listener: Listener<PageEvents[K]>,
  ): this {
    this.#events.once(event, listener);
    return this;
  }

  /**
   * Remove a listener. Removing the last listener for a subscription-backed
   * event closes the underlying stream.
   */
  off<K extends keyof PageEvents>(
    event: K,
    listener: Listener<PageEvents[K]>,
  ): this {
    this.#events.off(event, listener);
    return this;
  }

  /** Emit an event to its listeners (primarily internal). */
  emit<K extends keyof PageEvents>(event: K, payload: PageEvents[K]): boolean {
    return this.#events.emit(event, payload);
  }

  /** Remove all listeners for an event, or for every event when omitted. */
  removeAllListeners<K extends keyof PageEvents>(event?: K): this {
    this.#events.removeAllListeners(event);
    return this;
  }

  get #hasPendingLive(): boolean {
    return (
      this.#minting ||
      !!(
        this.#live &&
        !this.#live.settled &&
        (this.#live.id || this.#live.waiters)
      ) ||
      this.#previousLive.length > 0
    );
  }

  /** React to a listener add/remove: open on 0→1, close on 1→0. */
  #onListenerCountChange(event: keyof PageEvents, count: number): void {
    if (this._closed) return;
    if (!(event in SUBSCRIPTIONS)) return;
    if (count > 0) this.#startSubscription(event as string);
    else if (event !== 'liveComplete' || !this.#hasPendingLive)
      this.#stopSubscription(event as string);
  }

  /** Open the stream for `event` (idempotent; no-op if already active/starting). */
  #startSubscription(event: string): Promise<void> {
    if (this.#unsubscribe.has(event)) return Promise.resolve();
    const pending = this.#starting.get(event);
    if (pending) return pending;
    const starting = (async () => {
      // Drop this event's entry once the stream terminates, but only if it's
      // still ours — otherwise a `#startSubscription` can never reopen it (it
      // treats a present entry as "active"). Guarded so a later restart's
      // handle isn't clobbered by an earlier stream's terminal callback.
      let ownHandle: (() => void) | undefined;
      let terminated = false;
      const clearIfOwn = () => {
        terminated = true;
        if (ownHandle && this.#unsubscribe.get(event) === ownHandle) {
          this.#unsubscribe.delete(event);
        }
      };
      try {
        const spec = SUBSCRIPTIONS[event];
        const { query, variables } = buildOperation(
          event,
          null,
          spec.fields,
          spec.argTypes,
          'subscription',
        );
        const unsubscribe = await this.transport.subscribe(query, variables, {
          next: (data) => {
            if (event === 'liveComplete') {
              const completion = data?.[event] as LiveURLCompleteEvent;
              // IDs can be reused: the oldest pending handoff consumes its
              // completion before the current handoff.
              const target =
                this.#previousLive.find(
                  (state) => state.id === completion.liveURLId,
                ) ?? this.#live;
              if (target?.id === completion.liveURLId)
                target.resolve(completion);
              else if (target && !target.id && this.#minting)
                target.early.set(completion.liveURLId, completion);
              this.#previousLive = this.#previousLive.filter(
                (state) => !state.settled,
              );
            }
            this.#events.emit(
              event as keyof PageEvents,
              (data?.[event] ?? null) as PageEvents[keyof PageEvents],
            );
            if (event === 'liveComplete')
              this.#onListenerCountChange(
                event,
                this.#events.listenerCount(event),
              );
          },
          error: (err) => {
            if (event === 'liveComplete') this.#failLive(err);
            clearIfOwn();
            this.#events.emit('error', err);
          },
          complete: () => {
            clearIfOwn();
            if (event === 'liveComplete')
              this.#failLive(
                new ConnectionError('Live completion stream ended'),
              );
          },
        });
        ownHandle = unsubscribe;
        // The last listener may have been removed while we were connecting.
        if (
          terminated ||
          this._closed ||
          (this.#events.listenerCount(event as keyof PageEvents) === 0 &&
            !(event === 'liveComplete' && this.#hasPendingLive))
        ) {
          unsubscribe();
          return;
        }
        this.#unsubscribe.set(event, unsubscribe);
      } catch (err) {
        if (event === 'liveComplete') this.#failLive(err as Error);
        this.#events.emit('error', err as Error);
      } finally {
        this.#starting.delete(event);
      }
    })();
    this.#starting.set(event, starting);
    return starting;
  }

  #failLive(error: Error): void {
    this.#live?.reject(error);
    for (const state of this.#previousLive) state.reject(error);
    this.#previousLive = [];
  }

  /** Close the stream for `event` if one is open. */
  #stopSubscription(event: string): void {
    const unsubscribe = this.#unsubscribe.get(event);
    if (!unsubscribe) return;
    this.#unsubscribe.delete(event);
    unsubscribe();
  }

  /**
   * Transport deadline for an operation that carries a server-side `timeout`,
   * leaving the server enough room to return its own typed result instead of
   * racing the client timer at the same millisecond. A timeout of `0` means
   * "no timeout" and is passed through untouched.
   */
  protected transportTimeout(timeout?: number): number {
    if (timeout === undefined && this.#sessionTimeout !== undefined) {
      const connectTimeout = this.transport.operationTimeout();
      if (connectTimeout > 0)
        timeout = Math.max(connectTimeout, this.#sessionTimeout);
    }
    return this.transport.operationTimeout(
      timeout,
      OPERATION_TIMEOUT_CUSHION_MS,
    );
  }

  protected async execute<T>(
    mutationName: string,
    args: Record<string, unknown> | null,
    responseType: string,
    timeout?: number,
    optIn?: readonly string[],
  ): Promise<T> {
    if (mutationName === 'liveURL') {
      if (this.#minting)
        throw new Error(
          'Await the previous liveURL() call before minting another link',
        );
      this.#minting = true;
      if (this.#live?.id && !this.#live.settled)
        this.#previousLive.push(this.#live);
      const state = (this.#live =
        this.#live && !this.#live.id && !this.#live.settled
          ? this.#live
          : liveHandoff());
      try {
        await this.#startSubscription('liveComplete');
        if (!this.#unsubscribe.has('liveComplete'))
          throw new ConnectionError('Live completion subscription unavailable');
        const result = await this.#executeOperation<T>(
          mutationName,
          args,
          responseType,
          timeout,
          optIn,
        );
        state.id = (result as LiveURLResponse | null)?.liveURLId ?? undefined;
        if (!state.id) throw new Error('liveURL returned no liveURLId');
        const early = state.early.get(state.id);
        if (early) state.resolve(early);
        return result;
      } catch (error) {
        state.reject(error as Error);
        throw error;
      } finally {
        state.early.clear();
        this.#minting = false;
        this.#onListenerCountChange(
          'liveComplete',
          this.#events.listenerCount('liveComplete'),
        );
      }
    }
    return this.#executeOperation<T>(
      mutationName,
      args,
      responseType,
      timeout,
      optIn,
    );
  }

  /**
   * A solve can outlast a short connect `timeout`, so send that timeout for the
   * server to answer within. A call or session timeout already does that.
   */
  #withSolveTimeout(
    args: Record<string, unknown> | null,
  ): Record<string, unknown> | null {
    const timeout = this.transport.operationTimeout();
    return (args?.timeout ?? this.#sessionTimeout) === undefined &&
      timeout > 0 &&
      timeout < SERVER_OPERATION_TIMEOUT_MS
      ? { ...args, timeout }
      : args;
  }

  async #executeOperation<T>(
    mutationName: string,
    args: Record<string, unknown> | null,
    responseType: string,
    timeout?: number,
    optIn?: readonly string[],
  ): Promise<T> {
    const { query, variables } = buildOperation(
      mutationName,
      mutationName === 'solve' ? this.#withSolveTimeout(args) : args,
      selectionFor(responseType, optIn),
      ARG_TYPES[mutationName],
    );
    const result = await this.transport.send<Record<string, T>>(
      query,
      variables,
      timeout,
    );
    const value = result[mutationName];
    if (mutationName === 'preferences' && value && typeof value === 'object') {
      const applied = (value as { timeout?: unknown }).timeout;
      if (
        typeof applied === 'number' &&
        Number.isFinite(applied) &&
        applied > 0
      )
        this.#sessionTimeout = applied;
    }
    return value;
  }

  /** Wait for the current handoff (or the next mint). Timeout is in ms; omitted or 0 disables it.
   * A completion received before this call is retained until the next liveURL().
   */
  async waitForLiveComplete(
    options: { timeout?: number } = {},
  ): Promise<LiveURLCompleteEvent> {
    if (this.closed) throw new ConnectionError('Page is closed');
    const timeout = options.timeout ?? 0;
    if (!Number.isFinite(timeout) || timeout < 0)
      throw new Error('timeout must be a finite non-negative number');
    if (this.#live?.rejected) this.#live = undefined;
    const state = (this.#live ??= liveHandoff());
    state.waiters++;
    if (!state.settled) void this.#startSubscription('liveComplete');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!timeout) return await state.promise;
      return await Promise.race([
        state.promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new TimeoutError('Timed out waiting for liveComplete', {
                  timeoutMs: timeout,
                }),
              ),
            Math.min(timeout, TIMER_MAX_MS),
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      state.waiters--;
      if (
        this.#live === state &&
        !state.id &&
        !state.settled &&
        !state.waiters &&
        !this.#minting
      )
        this.#live = undefined;
      this.#onListenerCountChange(
        'liveComplete',
        this.#events.listenerCount('liveComplete'),
      );
    }
  }

  // --- Hand-written ergonomic overrides ---

  /** Opt-in remote response metadata keeps new clients compatible with older BQL schemas. */
  async goto(url: string, options?: GotoOptions): Promise<HTTPResponse | null> {
    const { remoteResponseMetadata = false, ...args } = options ?? {};
    return this.execute<HTTPResponse>(
      'goto',
      { url, ...args },
      'HTTPResponse',
      this.transportTimeout(options?.timeout),
      remoteResponseMetadata ? ['remoteMetadata'] : undefined,
    );
  }

  /** `navigation` is selected only with `waitUntil`, so plain clicks stay valid on older BQL servers. */
  async click(
    selector: string,
    options?: ClickOptions,
  ): Promise<ClickResponse> {
    return this.execute<ClickResponse>(
      'click',
      { selector, ...options },
      'ClickResponse',
      this.transportTimeout(options?.timeout),
      options?.waitUntil !== undefined ? ['navigation'] : undefined,
    );
  }

  /**
   * Response bodies are opt-in: selecting `body` makes BrowserQL ship the bytes
   * of every matched response, which for an unfiltered call is most of what the
   * page downloaded. `bodyEncoding` implies `body`, since the flag describes a
   * body the caller must have asked for to be able to read.
   */
  async response(options?: ResponseFilterOptions): Promise<ResponseResponse[]> {
    const { body = false, bodyEncoding = false, ...args } = options ?? {};
    // `bodyEncoding` already pulls in `body` — the dependency lives in
    // OPTIONAL_FIELDS, not here.
    const optIn = bodyEncoding ? ['bodyEncoding'] : body ? ['body'] : undefined;
    return (
      (await this.execute<ResponseResponse[]>(
        'response',
        args,
        'ResponseResponse',
        this.transportTimeout(options?.timeout),
        optIn,
      )) ?? []
    );
  }

  /**
   * Query the first match. `innerHTML`/`outerHTML` are opt-in via
   * `{ html: true }` — a serialized subtree per match is dead weight for the
   * common case of querying an element in order to act on it.
   */
  async $(
    selector: string,
    options?: QuerySelectorOptions,
  ): Promise<ElementHandle | null> {
    const { html = false, ...args } = options ?? {};
    const result = await this.execute<QuerySelectorResponse | null>(
      'querySelector',
      { selector, ...args },
      'QuerySelectorResponse',
      this.transportTimeout(options?.timeout),
      html ? ['html'] : undefined,
    );
    if (!result) return null;
    return new ElementHandle(this, selector, result);
  }

  /** Query every match. `innerHTML`/`outerHTML` are opt-in — see {@link Page.$}. */
  async $$(
    selector: string,
    options?: QuerySelectorOptions,
  ): Promise<ElementHandle[]> {
    const { html = false, ...args } = options ?? {};
    const results = await this.execute<QuerySelectorResponse[]>(
      'querySelectorAll',
      { selector, ...args },
      'QuerySelectorResponse',
      this.transportTimeout(options?.timeout),
      html ? ['html'] : undefined,
    );
    if (!results?.length) return [];
    const expression = selectorExpression(selector, true);
    return results.map(
      (result, index) =>
        new ElementHandle(this, `(${expression})[${index}]`, result),
    );
  }

  /** Varargs collapse to a single value or an array (puppeteer `select`). */
  async select(selector: string, ...values: string[]): Promise<SelectResponse> {
    const value = values.length === 1 ? values[0] : values;
    return this.execute<SelectResponse>(
      'select',
      {
        selector,
        value,
      },
      'SelectResponse',
    );
  }

  /** Varargs of cookie inputs. */
  async setCookie(...cookies: CookieInput[]): Promise<CookieResponse> {
    return this.execute<CookieResponse>(
      'cookies',
      {
        cookies,
      },
      'CookieResponse',
    );
  }

  /** Accepts a `Record` and reshapes it into the GraphQL `[HeaderInput]`. */
  async setExtraHTTPHeaders(
    headers: Record<string, string>,
  ): Promise<HTTPHeadersResponse> {
    const headerInputs: HeaderInput[] = Object.entries(headers).map(
      ([name, value]) => ({ name, value }),
    );
    return this.execute<HTTPHeadersResponse>(
      'setExtraHTTPHeaders',
      {
        headers: headerInputs,
      },
      'HTTPHeadersResponse',
    );
  }

  /** Serializes a function argument and unwraps the scalar result value. */
  async evaluate(
    content: string | ((...args: unknown[]) => unknown),
    options?: EvaluateOptions,
  ): Promise<string | null> {
    const code =
      typeof content === 'function' ? `(${content.toString()})()` : content;
    const result = await this.execute<EvaluateResponse>(
      'evaluate',
      {
        content: code,
        timeout: options?.timeout,
        url: options?.url,
      },
      'EvaluateResponse',
      this.transportTimeout(options?.timeout),
    );
    return result.value ?? null;
  }

  /**
   * Preserves the REST compatibility mode that considers an async function
   * complete once its returned promise settles, without changing the default
   * BrowserQL predicate semantics for other callers.
   */
  async waitForFunction(
    fn: string,
    options?: WaitForFunctionOptions,
  ): Promise<WaitForFunction> {
    const { completeOnPromiseResolution, ...args } = options ?? {};
    const isAsyncPredicate = /^\s*async\b/.test(fn);
    const predicate =
      completeOnPromiseResolution && isAsyncPredicate
        ? `async () => { await (${fn})(); return true; }`
        : fn;
    return this.execute<WaitForFunction>(
      'waitForFunction',
      { fn: predicate, ...args },
      'WaitForFunction',
      this.transportTimeout(options?.timeout),
    );
  }

  /**
   * Waits for a named DOM event to fire on the page's `document` or `window`,
   * such as `load`, `DOMContentLoaded`, or a custom event the page dispatches.
   * Event names are case-sensitive. This does not wait for the `console`,
   * `request` or `response` page events: use `page.once("console", …)`,
   * `waitForRequest()` or `waitForResponse()` for those.
   *
   * Leaves enough transport time for BrowserQL to return its own timeout
   * result instead of racing the client timer at the same millisecond.
   */
  async waitForEvent(
    event: string,
    options?: WaitForEventOptions,
  ): Promise<WaitForEvent> {
    return this.execute<WaitForEvent>(
      'waitForEvent',
      { event, ...options },
      'WaitForEvent',
      this.transportTimeout(options?.timeout),
    );
  }

  /**
   * Reads Puppeteer's client-only `path` option before sending the BrowserQL
   * mutation. Exactly one content source is required.
   */
  async addScriptTag(
    options?: AddScriptTagOptions,
  ): Promise<AddScriptTagResponse> {
    let { content = '', path, url } = options ?? {};
    if (+!!url + +!!path + +!!content !== 1) {
      throw new Error(
        'Exactly one of `url`, `path`, or `content` must be specified.',
      );
    }
    if (path) {
      content = await readTextFile(path);
      content += `//# sourceURL=${path.replace(/[\r\n\u2028\u2029]/g, '')}`;
    }
    return this.execute<AddScriptTagResponse>(
      'addScriptTag',
      {
        url,
        content: path || content ? content : undefined,
        id: options?.id,
        type: options?.type ?? 'text/javascript',
      },
      'AddScriptTagResponse',
    );
  }

  /**
   * Reads Puppeteer's client-only `path` option before sending the BrowserQL
   * mutation. Exactly one content source is required.
   */
  async addStyleTag(
    options?: AddStyleTagOptions,
  ): Promise<AddStyleTagResponse> {
    let { content = '', path, url } = options ?? {};
    if (+!!url + +!!path + +!!content !== 1) {
      throw new Error(
        'Exactly one of `url`, `path`, or `content` must be specified.',
      );
    }
    if (path) {
      content = await readTextFile(path);
      content += `/*# sourceURL=${path.replace(/\*\//g, '')}*/`;
    }
    return this.execute<AddStyleTagResponse>(
      'addStyleTag',
      {
        url,
        content: path || content ? content : undefined,
      },
      'AddStyleTagResponse',
    );
  }

  /** Accepts a bare URL string or an options object. */
  async waitForRequest(
    urlOrOptions?: string | WaitForRequestOptions,
  ): Promise<WaitForRequestResponse> {
    const opts =
      typeof urlOrOptions === 'string' ? { url: urlOrOptions } : urlOrOptions;
    return this.execute<WaitForRequestResponse>(
      'waitForRequest',
      {
        url: opts?.url,
        method: opts?.method,
        timeout: opts?.timeout,
      },
      'WaitForRequestResponse',
      this.transportTimeout(opts?.timeout),
    );
  }

  /**
   * Accepts a bare URL string or an options object. No cushion here: the args
   * carry no server-side `timeout`, so the client timer is the only one running
   * and there is no server result to wait for.
   */
  async waitForResponse(
    urlOrOptions?: string | WaitForResponseOptions,
  ): Promise<WaitForResponseResponse> {
    const opts =
      typeof urlOrOptions === 'string' ? { url: urlOrOptions } : urlOrOptions;
    return this.execute<WaitForResponseResponse>(
      'waitForResponse',
      {
        url: opts?.url,
        statuses: opts?.statuses,
      },
      'WaitForResponseResponse',
      opts?.timeout,
    );
  }

  /** Milliseconds → the GraphQL `time` arg, with a transport timeout cushion. */
  async waitForTimeout(ms: number): Promise<void> {
    await this.execute(
      'waitForTimeout',
      { time: ms },
      'WaitForTimeoutResponse',
      ms + OPERATION_TIMEOUT_CUSHION_MS,
    );
  }

  // --- Raw GraphQL / lifecycle ---

  async send<T = unknown>(query: string, options?: SendOptions): Promise<T> {
    return this.transport.send<T>(query, options?.variables, options?.timeout);
  }

  async close(): Promise<void> {
    this._closed = true;
    this.#failLive(new ConnectionError('Page is closed'));
    this.#unsubscribeTransport();
    this.#events.removeAllListeners();
    for (const unsubscribe of this.#unsubscribe.values()) unsubscribe();
    this.#unsubscribe.clear();
    // Closing the transport also tears down the subscription socket it owns.
    this.transport.close();
  }
}
