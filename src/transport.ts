import { BrowserQLError, ConnectionError, TimeoutError } from './errors.js';
import { createWebSocket, type SocketLike } from '#platform';
import type { CreateWebSocketOptions } from './platform-types.js';
import { PACKAGE_NAME, VERSION } from './version.js';

/**
 * The [graphql-transport-ws][spec] subprotocol every BrowserQL operation rides.
 * Queries, mutations, and subscriptions all travel over a single socket,
 * multiplexed by a per-operation `id`: a query/mutation yields one `next`
 * followed by `complete`; a subscription yields many `next` until it is stopped
 * or completes. The server negotiates this at the WebSocket handshake and, when
 * no subprotocol is offered, falls back to its legacy `{query}` → `{data}`
 * response protocol — so older clients keep working, but this client always
 * speaks graphql-transport-ws.
 *
 * [spec]: https://github.com/enisdenjo/graphql-ws/blob/master/PROTOCOL.md
 */
const SUBPROTOCOL = 'graphql-transport-ws';

/**
 * Extra transport time given to any operation that carries a server-side
 * `timeout` argument.
 *
 * Both timers measure the same wait, so without a gap they expire together and
 * which one wins is a coin toss. The server losing that toss is the expensive
 * outcome: its own typed result — a navigation or target error the caller can
 * act on — is replaced by a bare client-side timeout that says only "no reply".
 * The cushion makes the server's answer arrive first whenever there is one.
 */
export const OPERATION_TIMEOUT_CUSHION_MS = 5000;

/** BrowserQL's operation timeout when neither the call nor the session sets one. */
export const SERVER_OPERATION_TIMEOUT_MS = 30000;

/**
 * Largest delay `setTimeout` can actually schedule, and the ceiling every
 * transport deadline is clamped to.
 *
 * The delay is stored as a 32-bit signed integer, and anything larger is
 * silently rescheduled as `1` — so an over-long deadline does not wait longer,
 * it fires almost immediately. Without the clamp,
 * {@link OPERATION_TIMEOUT_CUSHION_MS} could push a timeout that was just
 * inside the range over it and turn a ~24 day wait into an instant failure.
 *
 * What the clamp gives up, against chaining bounded timers toward an absolute
 * deadline, is the cushion in the last 5 seconds of the range: a server-side
 * timeout of exactly this value gets no headroom, and one above it gets a
 * client deadline that expires before the server's. That band is not reachable
 * by a real caller — the platform's own operation deadlines are measured in
 * minutes to hours, and a wait measured in weeks ends when the socket closes,
 * not when this timer fires — and a caller who wants no deadline at all
 * already has an exact way to say so, since `timeout: 0` schedules no timer.
 * Against that, the clamp leaves no input worse off than it was: an over-range
 * delay used to reject after ~1ms and now waits out the maximum. Dropping the
 * timer entirely above the ceiling would keep the cushion, but it turns a
 * bounded deadline into a promise that may never settle, which is the worse
 * failure of the two.
 */
export const TIMER_MAX_MS = 2_147_483_647;

/** Extract a human-readable message from an error/close event, which differs
 * between `ws` (ErrorEvent with `.message`) and the browser (bare `Event`). */
function eventMessage(event: any): string {
  return (
    event?.message ?? event?.error?.message ?? event?.reason ?? 'unknown error'
  );
}

/** Callbacks for a single live subscription, keyed by operation id. */
export interface Subscriber {
  /** Called with `payload.data` for each `next` message. */
  next: (data: Record<string, unknown>) => void;
  /** Called on a server `error` message or an unexpected socket close. */
  error: (error: Error) => void;
  /** Called on a server `complete` message. */
  complete: () => void;
}

/**
 * A user-suppliable transport, modeled on puppeteer's `ConnectionTransport`.
 * Pass one via {@link ConnectOptions.transport} to send BrowserQL frames over
 * your own channel instead of the built-in WebSocket. The frames it relays are
 * `graphql-transport-ws` envelopes — the transport is just
 * the pipe, {@link Transport} does the framing on top.
 *
 * The library assigns `onmessage`/`onclose`/`onerror` after the transport is
 * created; the transport must invoke `onmessage` for every frame it receives,
 * `onclose` when the connection ends, and `onerror` on a transport error.
 * `send` transmits one text frame; `close` tears the connection down.
 */
export interface ConnectionTransport {
  send(message: string): void;
  close(): void;
  onmessage?: (message: string) => void;
  /** Pass the close event when available. A numeric `code` and string
   * `reason` are exposed on the resulting {@link ConnectionError}. */
  onclose?: (event?: unknown) => void;
  onerror?: (error: unknown) => void;
}

/**
 * Builds a {@link ConnectionTransport} for a given endpoint URL. Supply one via
 * {@link ConnectOptions.transport} to override the default WebSocket transport.
 * The returned promise must resolve only once the connection is open — the
 * library begins sending frames as soon as it resolves. This is a factory
 * rather than a single instance because {@link Browser.newPage} invokes it per
 * page and {@link Transport} assigns `onmessage`/`onclose`/`onerror` on the
 * returned transport each time — so every page must get a fresh transport
 * instance. Reusing one instance across pages would overwrite the earlier
 * pages' handlers and cross-wire their frames, unless the transport itself
 * multiplexes.
 */
export type TransportFactory = (
  url?: string,
  options?: CreateWebSocketOptions,
) => ConnectionTransport | Promise<ConnectionTransport>;

/**
 * The built-in {@link ConnectionTransport}: a WebSocket via `#platform` (native
 * in the browser, `ws` in Node so the User-Agent header can be sent). This is
 * what the library uses whenever no custom `transport` is supplied — connecting
 * to a WebSocket URL goes through {@link WebSocketTransport.create}, which
 * negotiates the `graphql-transport-ws` subprotocol.
 */
export class WebSocketTransport implements ConnectionTransport {
  onmessage?: (message: string) => void;
  onclose?: (event?: unknown) => void;
  onerror?: (error: unknown) => void;

  /** Opens a WebSocket to `url` and resolves once it is connected. */
  static create(
    url: string,
    headers?: Record<string, string>,
    protocols?: string | string[],
    options?: CreateWebSocketOptions,
  ): Promise<WebSocketTransport> {
    return new Promise<WebSocketTransport>((resolve, reject) => {
      const ws: SocketLike = createWebSocket(url, headers, protocols, options);

      // `ws` ignores the EventTarget `{ once: true }` option, so the connect
      // handlers are torn down explicitly — identical behavior in both runtimes.
      const cleanup = () => {
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onConnectError);
      };

      const onOpen = () => {
        cleanup();
        resolve(new WebSocketTransport(ws));
      };

      const onConnectError = (event: any) => {
        cleanup();
        reject(
          new ConnectionError(
            `WebSocket connection failed: ${eventMessage(event)}`,
          ),
        );
      };

      ws.addEventListener('open', onOpen);
      ws.addEventListener('error', onConnectError);
    });
  }

  private constructor(private readonly ws: SocketLike) {
    ws.addEventListener('message', (event: any) => {
      const { data } = event;
      this.onmessage?.(typeof data === 'string' ? data : data.toString());
    });

    ws.addEventListener('error', (event: any) => {
      this.onerror?.(
        new ConnectionError(`WebSocket error: ${eventMessage(event)}`),
      );
    });

    ws.addEventListener('close', (event: unknown) => {
      this.onclose?.(event);
    });
  }

  send(message: string): void {
    this.ws.send(message);
  }

  close(): void {
    this.ws.close();
  }
}

/** Factory used when no custom `transport` is supplied — sends the library
 * User-Agent so Node connections are identifiable server-side, and requests the
 * graphql-transport-ws subprotocol at the handshake. */
function defaultTransportFactory(
  url?: string,
  options?: CreateWebSocketOptions,
): Promise<ConnectionTransport> {
  if (!url) {
    throw new ConnectionError(
      'A browserWSEndpoint is required when no custom transport is provided',
    );
  }
  return WebSocketTransport.create(
    url,
    { 'User-Agent': `${PACKAGE_NAME}/${VERSION}` },
    SUBPROTOCOL,
    options,
  );
}

/** The `payload` of a graphql-transport-ws `next` frame: a GraphQL result. */
interface NextPayload {
  data?: Record<string, unknown>;
  errors?: Array<{ message: string }>;
}

/**
 * An in-flight operation, addressed by its graphql-transport-ws `id`. Both a
 * request (query/mutation) and a subscription implement this; the transport's
 * message loop routes `next`/`error`/`complete` frames to it without caring
 * which kind it is.
 */
interface Operation {
  onNext: (payload: NextPayload | undefined) => void;
  onError: (errors: Array<{ message: string }>) => void;
  onComplete: () => void;
  /** The socket dropped before the operation terminated. */
  onSocketClose: (error: Error) => void;
}

export class Transport {
  #transport: ConnectionTransport | null = null;
  #ready: Promise<void> | null = null;
  /** Explicit connect/subscription callers retain the dial until it settles. */
  #connectRequested = false;
  #connectWaiters = 0;
  #operations = new Map<string, Operation>();
  #nextId = 0;
  #closed = false;
  #closeDetails?: { code: number; reason: string };
  /** Set once {@link connect} has wired the transport and sent connection_init;
   * lets `send`/`subscribe` dispatch synchronously without re-awaiting. */
  #connected = false;
  /** Set once the server's `connection_ack` is seen (consumed, not routed). */
  #acked = false;
  /** Raw-frame subscribers registered via {@link Transport.onMessage}. */
  #messageListeners = new Set<(message: string) => void>();

  constructor(
    private readonly url: string | undefined,
    private readonly defaultTimeout: number = 30000,
    private readonly transportFactory: TransportFactory = defaultTransportFactory,
    /** Dial deadline. Defaults to {@link defaultTimeout}. */
    private readonly connectTimeout?: number,
  ) {}

  /**
   * Deadline for opening the socket. Separate from the per-operation default so
   * a long `timeout` does not also mean a long wait for a queued session.
   */
  #dialDeadline(): number {
    return this.operationTimeout(this.connectTimeout);
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Resolve a per-operation timeout against the transport default. */
  operationTimeout(timeout?: number, cushion = 0): number {
    const resolved = timeout ?? this.defaultTimeout;
    return resolved > 0 ? resolved + cushion : resolved;
  }

  /**
   * Subscribe to every raw frame the transport receives — in addition to the
   * per-operation routing, and including frames with no matching operation
   * (e.g. server-pushed data over a custom {@link ConnectionTransport}). The
   * `connection_ack` handshake frame is consumed internally and not delivered.
   * Returns an unsubscribe function.
   */
  onMessage(listener: (message: string) => void): () => void {
    this.#messageListeners.add(listener);
    return () => this.#messageListeners.delete(listener);
  }

  /**
   * Build the transport (via the factory) and send the graphql-transport-ws
   * `connection_init`. Idempotent: repeated calls return the same in-flight
   * promise. Resolves once the transport is wired and `connection_init` is
   * sent; the server's `connection_ack` is consumed asynchronously. Frames ride
   * a single ordered channel, so operations sent right after `connect()`
   * resolves still arrive after `connection_init` server-side.
   *
   * The dial is bounded by `connectTimeout`, falling back to the transport's
   * default timeout when none was given; a non-positive resolved value means no
   * deadline. That bound lives here, on the one shared idempotent dial, rather
   * than on whichever operation happened to trigger it — `Browser.newPage`
   * awaits this directly, so a bound applied only inside `send`/`subscribe`
   * would never run on the connect that actually happens.
   */
  connect(): Promise<void> {
    this.#connectRequested = true;
    return this.#startConnect();
  }

  /** Start the shared dial without granting an operation permanent ownership. */
  #startConnect(): Promise<void> {
    if (this.#ready) return this.#ready;
    this.#ready = this.#dialWithin(this.#dialDeadline());
    return this.#ready;
  }

  /**
   * Race the dial against `deadline`, rejecting with a {@link TimeoutError} if
   * it wins. A BrowserQL endpoint under load accepts the socket and holds the
   * upgrade open until a worker frees up, and that queue is longest exactly
   * where sessions are dearest to launch — so an unbounded dial makes a queued
   * session indistinguishable from a hang.
   *
   * A `deadline` of `0` (or less) means "no timeout".
   */
  async #dialWithin(deadline: number): Promise<void> {
    if (deadline <= 0) return this.#doConnect();

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.#doConnect(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => {
              // Retire the transport so the dial it is still waiting on gets
              // closed in `#doConnect` instead of dangling. This is terminal for
              // the transport (and so for its Page) — the dial it depends on
              // failed. The endpoint is deliberately kept out of the message:
              // `url` carries the token.
              this.close();
              reject(
                new TimeoutError(
                  `Timed out after ${deadline}ms connecting to the BrowserQL endpoint — it may be queuing the session; check concurrency and connectTimeout before starting another session`,
                  { operation: 'connect', timeoutMs: deadline },
                ),
              );
            },
            Math.min(deadline, TIMER_MAX_MS),
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #doConnect(): Promise<void> {
    // Any non-positive resolved timeout means "no deadline", so it must reach
    // `ws` as undefined rather than as a negative number it would misread.
    const handshakeDeadline = this.operationTimeout(this.connectTimeout, 1000);
    const transport = await this.transportFactory(this.url, {
      // Deliberately looser than the race above, so a stalled handshake is
      // reported as the documented TimeoutError rather than whichever of the
      // two deadlines happened to fire first. `ws` aborting the dial is the
      // backstop that actually frees the socket; the race is what names the
      // failure, and it also covers the browser binding and custom factories,
      // neither of which honors this.
      handshakeTimeout:
        handshakeDeadline > 0
          ? Math.min(handshakeDeadline, TIMER_MAX_MS)
          : /* no deadline */ undefined,
    });

    // A dial that lost the race in `#dialWithin` leaves this transport closed.
    // Whatever it opened after we gave up is nobody's socket, so shut it
    // rather than leaking it for the life of the process.
    if (this.#closed) {
      transport.close();
      throw this.#connectionError('not connected');
    }

    this.#transport = transport;

    transport.onmessage = (message) => this.#onFrame(message);
    transport.onerror = (error) => this.#onError(error);
    transport.onclose = (event) => this.#onClose(event);

    this.#send({ type: 'connection_init' });
    this.#connected = true;
  }

  /**
   * Await the shared dial and return what is left of `budget` for the operation
   * itself, so a caller's timeout covers connecting rather than restarting
   * after it. Callers must check {@link Transport.#connected} first — the
   * connected path has to stay synchronous, so this is only reached cold.
   *
   * A budget of `0` (or less) means "no timeout" and is passed through as-is.
   */
  async #awaitConnect(budget: number): Promise<number> {
    const startedAt = Date.now();
    if (budget <= 0) {
      await this.connect();
      return budget;
    }

    // Race the caller's budget against the shared dial. The dial is bounded by
    // the transport default, which can be far longer than this call asked for —
    // without this race a `{ timeout: 20 }` call would sit through a 30s dial.
    // Keep the dial only while another operation or an explicit connect caller
    // still owns it. Otherwise a late factory result would leak a session.
    this.#connectWaiters++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.#startConnect(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new TimeoutError(
                  `Timed out after ${budget}ms waiting for the BrowserQL connection to open — it may be queuing the session; check concurrency and timeout settings before starting another session`,
                  { operation: 'connect', timeoutMs: budget },
                ),
              ),
            Math.min(budget, TIMER_MAX_MS),
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
      this.#connectWaiters--;
      if (
        !this.#connected &&
        !this.#connectRequested &&
        this.#connectWaiters === 0
      ) {
        this.close();
      }
    }

    // Keep a millisecond back so a connect that ate the whole budget still
    // reports the operation timing out rather than waiting forever.
    return Math.max(1, budget - (Date.now() - startedAt));
  }

  /**
   * Run a query or mutation and resolve with its `data` object. The operation
   * emits a single `next` (whose `data` is captured) followed by `complete`
   * (which resolves); a pre-execution `error` frame or GraphQL `errors` reject
   * with {@link BrowserQLError}.
   */
  async send<T>(
    query: string,
    variables?: Record<string, unknown>,
    timeout?: number,
  ): Promise<T> {
    if (this.#closed) {
      throw this.#connectionError('not connected');
    }
    // `budget` is what the caller asked for; `remaining` is what the connect
    // left of it. The timer runs on the remainder, but reports the budget —
    // that is the elapsed time the caller actually experiences.
    // Stay synchronous once connected: callers (and custom transports) rely on
    // the subscribe frame being dispatched before `send` returns, so the
    // already-connected path must not introduce a microtask.
    const budget = this.operationTimeout(timeout);
    const remaining = this.#connected
      ? budget
      : await this.#awaitConnect(budget);
    if (this.#closed || !this.#transport) {
      throw this.#connectionError('not connected');
    }

    const id = String(++this.#nextId);
    return new Promise<T>((resolve, reject) => {
      const timer =
        remaining > 0
          ? setTimeout(
              () => {
                this.stop(id);
                const operation = query.substring(0, 50);
                reject(
                  new TimeoutError(
                    `Operation timed out after ${budget}ms: ${operation} — increase the per-call timeout or verify the target is reachable`,
                    { operation, timeoutMs: budget },
                  ),
                );
              },
              Math.min(remaining, TIMER_MAX_MS),
            )
          : undefined;

      let data: Record<string, unknown> = {};
      this.#operations.set(id, {
        onNext: (payload) => {
          if (payload?.errors && payload.errors.length > 0) {
            if (timer) clearTimeout(timer);
            reject(new BrowserQLError(payload.errors));
          } else {
            data = payload?.data ?? {};
          }
        },
        onError: (errors) => {
          if (timer) clearTimeout(timer);
          reject(new BrowserQLError(errors));
        },
        onComplete: () => {
          if (timer) clearTimeout(timer);
          resolve(data as T);
        },
        onSocketClose: (error) => {
          if (timer) clearTimeout(timer);
          reject(error);
        },
      });

      this.#send({
        id,
        type: 'subscribe',
        payload: variables ? { query, variables } : { query },
      });
    });
  }

  /**
   * Open a subscription. Returns an unsubscribe function that completes just
   * this stream. Streamed values and errors are delivered to `handlers`.
   */
  async subscribe(
    query: string,
    variables: Record<string, unknown>,
    handlers: Subscriber,
  ): Promise<() => void> {
    // Same synchronous fast path as `send` — see the note there.
    if (!this.#connected) await this.connect();
    if (this.#closed || !this.#transport) {
      throw this.#connectionError('not connected');
    }

    const id = String(++this.#nextId);
    this.#operations.set(id, {
      onNext: (payload) => {
        if (payload?.errors && payload.errors.length > 0) {
          handlers.error(new BrowserQLError(payload.errors));
        } else {
          handlers.next(payload?.data ?? {});
        }
      },
      onError: (errors) => handlers.error(new BrowserQLError(errors)),
      onComplete: () => handlers.complete(),
      onSocketClose: (error) => handlers.error(error),
    });
    this.#send({ id, type: 'subscribe', payload: { query, variables } });
    return () => this.stop(id);
  }

  /** Complete a single operation without tearing down the socket. */
  private stop(id: string): void {
    if (!this.#operations.delete(id)) return;
    if (this.#transport && !this.#closed) {
      this.#send({ id, type: 'complete' });
    }
  }

  close(): void {
    this.#closed = true;
    if (this.#transport) {
      this.#transport.close();
      this.#transport = null;
    }
  }

  #send(message: Record<string, unknown>): void {
    this.#transport?.send(JSON.stringify(message));
  }

  /** Route one raw inbound frame: consume the handshake ack, broadcast to raw
   * subscribers, then dispatch graphql-transport-ws framing to operations. */
  #onFrame(raw: string): void {
    let message: { type?: string; id?: string; payload?: unknown };
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }

    if (!this.#acked && message.type === 'connection_ack') {
      this.#acked = true;
      return;
    }

    // Broadcast every non-ack frame first, so subscribers see server-pushed
    // frames that have no matching operation (which the switch below drops).
    for (const listener of this.#messageListeners) {
      try {
        listener(raw);
      } catch {
        // A subscriber throwing must not break the transport or other listeners.
      }
    }

    this.#handleMessage(message);
  }

  #handleMessage(message: {
    type?: string;
    id?: string;
    payload?: unknown;
  }): void {
    switch (message.type) {
      case 'ping':
        this.#send({ type: 'pong' });
        return;
      case 'pong':
        return;
      case 'next': {
        if (!message.id) return;
        this.#operations
          .get(message.id)
          ?.onNext(message.payload as NextPayload | undefined);
        return;
      }
      case 'error': {
        if (!message.id) return;
        const operation = this.#operations.get(message.id);
        this.#operations.delete(message.id);
        const errors = Array.isArray(message.payload)
          ? (message.payload as Array<{ message: string }>)
          : [{ message: 'Operation error' }];
        operation?.onError(errors);
        return;
      }
      case 'complete': {
        if (!message.id) return;
        const operation = this.#operations.get(message.id);
        this.#operations.delete(message.id);
        operation?.onComplete();
        return;
      }
    }
  }

  #onError(error: unknown): void {
    this.#failAll(
      error instanceof Error
        ? error
        : new ConnectionError(`WebSocket error: ${String(error)}`),
    );
  }

  #onClose(event: unknown): void {
    if (!this.#closed && event !== null && typeof event === 'object') {
      const { code, reason } = event as { code?: unknown; reason?: unknown };
      if (typeof code === 'number') {
        this.#closeDetails = {
          code,
          reason: typeof reason === 'string' ? reason : '',
        };
      }
    }
    this.#closed = true;
    this.#transport = null;
    this.#failAll(this.#connectionError('closed'));
  }

  #connectionError(state: 'closed' | 'not connected'): ConnectionError {
    const message =
      state === 'closed' ? 'WebSocket closed' : 'WebSocket is not connected';
    if (!this.#closeDetails) return new ConnectionError(message);

    const { code, reason } = this.#closeDetails;
    const prefix = state === 'closed' ? 'code' : 'closed with code';
    return new ConnectionError(
      `${message} (${prefix} ${code}${reason ? `: ${reason}` : ''})`,
      this.#closeDetails,
    );
  }

  #failAll(error: Error): void {
    const operations = [...this.#operations.values()];
    this.#operations.clear();
    for (const operation of operations) operation.onSocketClose(error);
  }
}
