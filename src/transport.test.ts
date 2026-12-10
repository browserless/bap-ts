import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { WebSocketServer } from 'ws';
import {
  OPERATION_TIMEOUT_CUSHION_MS,
  TIMER_MAX_MS,
  Transport,
  type ConnectionTransport,
} from './transport.js';
import { Browserless } from './browserless.js';
import { ConnectionError, TimeoutError } from './errors.js';
import type { CreateWebSocketOptions } from './platform-types.js';
import { PACKAGE_NAME, VERSION } from './version.js';

/** An in-memory {@link ConnectionTransport} for exercising a user-supplied
 * transport without a real socket. `receive` simulates an inbound frame. */
class FakeTransport implements ConnectionTransport {
  sent: string[] = [];
  closed = false;
  onmessage?: (message: string) => void;
  onclose?: (event?: unknown) => void;
  onerror?: (error: unknown) => void;

  constructor(private readonly closeEvent?: unknown) {}

  send(message: string): void {
    this.sent.push(message);
  }

  close(): void {
    this.closed = true;
    this.onclose?.(this.closeEvent);
  }

  receive(message: string): void {
    this.onmessage?.(message);
  }
}

describe('Transport handshake', () => {
  let server: WebSocketServer;
  let port: number;
  let lastUserAgent: string | undefined;

  beforeAll(async () => {
    server = new WebSocketServer({ port: 0 });
    server.on('connection', (socket, request) => {
      lastUserAgent = request.headers['user-agent'];
      socket.on('message', (raw) => {
        const { type } = JSON.parse(raw.toString());
        if (type === 'connection_init') {
          socket.send(JSON.stringify({ type: 'connection_ack' }));
        } else if (type === 'subscribe') {
          socket.close(1013, 'Request has timed out');
        }
      });
    });
    await new Promise<void>((resolve) => server.once('listening', resolve));
    port = (server.address() as { port: number }).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('sends the package name and version as the User-Agent', async () => {
    const transport = new Transport(`ws://127.0.0.1:${port}`);
    await transport.connect();
    transport.close();

    expect(lastUserAgent).toBe(`${PACKAGE_NAME}/${VERSION}`);
  });

  it('reports the server session timeout for a pending request and later calls', async () => {
    const transport = new Transport(`ws://127.0.0.1:${port}`, 1000);
    const details = {
      code: 'CONNECTION',
      closeCode: 1013,
      closeReason: 'Request has timed out',
    };

    try {
      const error = await transport.send('query { ping }').catch((e) => e);
      expect(error).toBeInstanceOf(ConnectionError);
      expect(error).toMatchObject({
        ...details,
        message: 'WebSocket closed (code 1013: Request has timed out)',
      });

      const closed = {
        ...details,
        message:
          'WebSocket is not connected (closed with code 1013: Request has timed out)',
      };
      await expect(transport.send('query { ping }')).rejects.toMatchObject(
        closed,
      );
      await expect(
        transport.subscribe(
          'subscription { ping }',
          {},
          {
            next() {},
            error() {},
            complete() {},
          },
        ),
      ).rejects.toMatchObject(closed);
    } finally {
      transport.close();
    }
  });
});

describe('Transport close events', () => {
  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a string', 'Request has timed out'],
    ['a string code', { code: '1013', reason: 'Request has timed out' }],
    ['a caller-initiated close', { code: 1005, reason: '' }, true],
  ])('keeps generic errors for %s', async (_name, event, callerClosed) => {
    const fake = new FakeTransport(event);
    const transport = new Transport('ws://unused', 0, () => fake);
    await transport.connect();
    const pending = transport.send('query { ping }');
    if (callerClosed) transport.close();
    else fake.onclose?.(event);

    const inFlight = await pending.catch((error) => error);
    const later = await transport
      .send('query { ping }')
      .catch((error) => error);
    expect(inFlight.message).toBe('WebSocket closed');
    expect(later.message).toBe('WebSocket is not connected');
    for (const error of [inFlight, later]) {
      expect(error).toBeInstanceOf(ConnectionError);
      expect(error.closeCode).toBeUndefined();
      expect(error.closeReason).toBeUndefined();
    }
  });

  it.each([
    [{ code: 1006, reason: '' }, '', '1006'],
    [{ code: 1000 }, '', '1000'],
    [{ code: 1000, reason: 42 }, '', '1000'],
    [
      { code: 1013, reason: 'Request has timed out' },
      'Request has timed out',
      '1013: Request has timed out',
    ],
  ] as const)(
    'preserves the first close details for %j',
    async (event, reason, description) => {
      const fake = new FakeTransport();
      const transport = new Transport('ws://unused', 0, () => fake);
      await transport.connect();
      const pending = transport.send('query { ping }');
      fake.onclose?.(event);
      fake.onclose?.({ code: 1005, reason: '' });
      const details = { closeCode: event.code, closeReason: reason };

      await expect(pending).rejects.toMatchObject({
        ...details,
        message: `WebSocket closed (code ${description})`,
      });
      await expect(transport.send('query { ping }')).rejects.toMatchObject({
        ...details,
        message: `WebSocket is not connected (closed with code ${description})`,
      });
    },
  );

  it('allows manually constructed connection errors without close details', () => {
    const error = new ConnectionError('connection failed');
    expect(error.code).toBe('CONNECTION');
    expect(error.closeCode).toBeUndefined();
    expect(error.closeReason).toBeUndefined();
  });
});

describe('Transport connect budget', () => {
  /** A dial that never lands — what a queued BrowserQL session looks like. */
  const stalledDial = () => new Promise<ConnectionTransport>(() => {});

  // The socket-level deadline is deliberately looser than the race in
  // `connect`, so a stalled handshake is reported as the documented
  // TimeoutError rather than as whichever deadline happened to fire first.
  it.each([
    ['a positive timeout becomes a looser handshake deadline', 1234, 2234],
    ['a disabled timeout leaves the handshake unbounded', 0, undefined],
    ['a negative timeout leaves the handshake unbounded', -1, undefined],
    ['a large handshake deadline is clamped', TIMER_MAX_MS, TIMER_MAX_MS],
  ])('%s', async (_name, timeout, expected) => {
    let seen: CreateWebSocketOptions | undefined;
    const transport = new Transport('ws://unused', timeout, (_url, options) => {
      seen = options;
      return new FakeTransport();
    });

    await transport.connect();

    expect(seen?.handshakeTimeout).toBe(expected);
  });

  it('bounds the dial with connectTimeout when operations get a longer budget', async () => {
    // The point of the option: long operations, fail-fast on a queued session.
    const browser = Browserless.connect({
      browserWSEndpoint: 'ws://unused',
      timeout: 300_000,
      connectTimeout: 20,
      transport: stalledDial,
    });

    const startedAt = Date.now();
    const error = await browser.newPage().catch((e) => e);

    expect(error).toBeInstanceOf(TimeoutError);
    expect(error.timeoutMs).toBe(20);
    expect(Date.now() - startedAt).toBeLessThan(1000);
  });

  it('derives the handshake deadline from connectTimeout, not the operation default', async () => {
    let seen: CreateWebSocketOptions | undefined;
    const transport = new Transport(
      'ws://unused',
      300_000,
      (_url, options) => {
        seen = options;
        return new FakeTransport();
      },
      1234,
    );

    await transport.connect();

    expect(seen?.handshakeTimeout).toBe(2234);
  });

  it('reports a connect that never completes as a TimeoutError, and retires the transport', async () => {
    const transport = new Transport('ws://unused', 20, stalledDial);

    await expect(transport.send('query { ping }')).rejects.toBeInstanceOf(
      TimeoutError,
    );
    expect(transport.closed).toBe(true);
    await expect(transport.send('query { ping }')).rejects.toThrow(
      /WebSocket is not connected/,
    );
  });

  it('bounds the dial that Browser.newPage awaits directly', async () => {
    // newPage awaits `connect()` itself, so a bound applied only inside
    // send/subscribe would never run on the connect that actually happens.
    // A factory that ignores the handshake deadline models both the browser
    // binding and any custom transport.
    const browser = Browserless.connect({
      browserWSEndpoint: 'ws://unused',
      timeout: 20,
      transport: stalledDial,
    });

    await expect(browser.newPage()).rejects.toBeInstanceOf(TimeoutError);
  });

  it('keeps the endpoint out of the timeout message, since it carries the token', async () => {
    const transport = new Transport(
      'wss://production-sfo.browserless.io/chromium/bql?token=super-secret',
      20,
      stalledDial,
    );

    const error = await transport.send('query { ping }').catch((e) => e);

    expect(error).toBeInstanceOf(TimeoutError);
    expect(error.message).not.toContain('super-secret');
    expect(error.message).toContain('connecting to the BrowserQL endpoint');
  });

  it('closes a dial that lands after the budget expired', async () => {
    const fake = new FakeTransport();
    let land!: () => void;
    const transport = new Transport(
      'ws://unused',
      20,
      () =>
        new Promise<ConnectionTransport>((resolve) => {
          land = () => resolve(fake);
        }),
    );

    await expect(transport.send('query { ping }')).rejects.toThrow(
      TimeoutError,
    );

    land();
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Nobody owns this socket any more — leaving it open leaks a browser
    // session server-side for as long as the process runs.
    expect(fake.closed).toBe(true);
  });

  it('honors a short per-call timeout while a longer shared dial is pending', async () => {
    // The shared dial is bounded by the transport default, which can be far
    // longer than an individual call asked for.
    const transport = new Transport('ws://unused', 5000, stalledDial);

    const startedAt = Date.now();
    const error = await transport
      .send('query { ping }', undefined, 20)
      .catch((e) => e);

    expect(error).toBeInstanceOf(TimeoutError);
    expect(error.timeoutMs).toBe(20);
    expect(Date.now() - startedAt).toBeLessThan(1000);
    // No other caller owns the dial, so a late result must be retired.
    expect(transport.closed).toBe(true);
  });

  it.each([1, 2])(
    'closes a late dial after all %s send waiters time out',
    async (count) => {
      const fake = new FakeTransport();
      let land!: () => void;
      const transport = new Transport(
        'ws://unused',
        5000,
        () =>
          new Promise<ConnectionTransport>((resolve) => {
            land = () => resolve(fake);
          }),
      );
      const calls = Array.from({ length: count }, (_, index) =>
        transport
          .send('query { ping }', undefined, 10 + index * 10)
          .catch((error) => error),
      );
      for (const error of await Promise.all(calls)) {
        expect(error).toBeInstanceOf(TimeoutError);
      }
      land();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fake.closed).toBe(true);
      expect(fake.sent).toEqual([]);
    },
  );

  it.each(['connect', 'send', 'unbounded send', 'subscribe'] as const)(
    'keeps the shared dial for a remaining %s caller',
    async (owner) => {
      const fake = new FakeTransport();
      let land!: () => void;
      let dials = 0;
      const transport = new Transport('ws://unused', 5000, () => {
        dials++;
        return new Promise<ConnectionTransport>((resolve) => {
          land = () => resolve(fake);
        });
      });
      const short = transport.send('query { ping }', undefined, 10);
      const remaining =
        owner === 'connect'
          ? transport.connect()
          : owner === 'send' || owner === 'unbounded send'
            ? transport.send(
                'query { ping }',
                undefined,
                owner === 'send' ? 500 : 0,
              )
            : transport.subscribe(
                'subscription { ping }',
                {},
                {
                  next() {},
                  error() {},
                  complete() {},
                },
              );
      await expect(short).rejects.toBeInstanceOf(TimeoutError);
      expect(transport.closed).toBe(false);
      land();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(dials).toBe(1);
      expect(fake.closed).toBe(false);
      fake.receive(
        JSON.stringify({
          type: 'next',
          id: '1',
          payload: { data: { ping: 7 } },
        }),
      );
      fake.receive(JSON.stringify({ type: 'complete', id: '1' }));
      if (owner === 'send' || owner === 'unbounded send')
        await expect(remaining).resolves.toEqual({ ping: 7 });
      else await remaining;
      transport.close();
    },
  );

  it('charges connect time against the operation budget', async () => {
    const fake = new FakeTransport();
    const transport = new Transport(
      'ws://unused',
      60,
      () =>
        new Promise<ConnectionTransport>((resolve) =>
          setTimeout(() => resolve(fake), 45),
        ),
    );

    const startedAt = Date.now();
    // Nothing ever answers the operation, so it runs out the rest of the budget.
    await expect(transport.send('query { ping }')).rejects.toThrow(
      TimeoutError,
    );
    const elapsed = Date.now() - startedAt;

    // ~60ms total: 45ms of connect leaves 15ms for the operation. Arming a
    // fresh 60ms timer after the socket came up would land near 105ms.
    expect(elapsed).toBeLessThan(90);
  });
});

describe('Transport timeout clamping', () => {
  it('keeps an oversized cold-connect budget from expiring immediately', async () => {
    const fake = new FakeTransport();
    const transport = new Transport(
      'ws://unused',
      TIMER_MAX_MS * 10,
      () => new Promise((resolve) => setTimeout(() => resolve(fake), 20)),
    );
    const pending = transport.send('query { ping }');
    const outcome = await Promise.race([
      pending.then(
        () => 'settled',
        () => 'settled',
      ),
      new Promise((resolve) => setTimeout(() => resolve('waiting'), 50)),
    ]);

    expect(outcome).toBe('waiting');
    expect(transport.closed).toBe(false);
    fake.receive(
      JSON.stringify({ type: 'next', id: '1', payload: { data: { ping: 1 } } }),
    );
    fake.receive(JSON.stringify({ type: 'complete', id: '1' }));
    await expect(pending).resolves.toEqual({ ping: 1 });
    transport.close();
  });

  // `setTimeout` stores its delay in a 32-bit signed integer and silently
  // reschedules anything larger as 1ms, so an over-long deadline fires almost
  // at once instead of waiting. The cushion can push a timeout that was just
  // inside that range over it, which would turn a long wait into an instant
  // failure — the one case where adding headroom made an operation fail sooner.
  it('does not let the cushion turn a near-maximum timeout into an instant failure', async () => {
    const fake = new FakeTransport();
    const transport = new Transport('ws://unused', 30000, () => fake);
    await transport.connect();

    // A server-side timeout that fits the timer range on its own...
    const serverTimeout = TIMER_MAX_MS - 1000;
    // ...but no longer fits once the transport cushion is added to it.
    const withCushion = serverTimeout + OPERATION_TIMEOUT_CUSHION_MS;
    expect(withCushion).toBeGreaterThan(TIMER_MAX_MS);

    const pending = transport.send('query { ping }', undefined, withCushion);

    const outcome = await Promise.race([
      pending.then(
        () => 'settled',
        () => 'settled',
      ),
      new Promise((resolve) => setTimeout(() => resolve('waiting'), 50)),
    ]);

    // Unclamped this rejects after ~1ms; clamped it is still waiting.
    expect(outcome).toBe('waiting');

    // Complete the operation so its timer is cleared.
    fake.receive(
      JSON.stringify({ type: 'next', id: '1', payload: { data: { ping: 1 } } }),
    );
    fake.receive(JSON.stringify({ type: 'complete', id: '1' }));
    await pending;
  });

  it('waits out the maximum for a deadline past the timer range', async () => {
    const fake = new FakeTransport();
    const transport = new Transport('ws://unused', 30000, () => fake);
    await transport.connect();

    // No cushion involved — this is a caller asking directly for a deadline
    // the runtime cannot schedule, which rejected after ~1ms before the clamp.
    const pending = transport.send(
      'query { ping }',
      undefined,
      TIMER_MAX_MS * 10,
    );

    const outcome = await Promise.race([
      pending.then(
        () => 'settled',
        () => 'settled',
      ),
      new Promise((resolve) => setTimeout(() => resolve('waiting'), 50)),
    ]);

    expect(outcome).toBe('waiting');

    fake.receive(
      JSON.stringify({ type: 'next', id: '1', payload: { data: { ping: 1 } } }),
    );
    fake.receive(JSON.stringify({ type: 'complete', id: '1' }));
    await pending;
  });
});

describe('Custom transport override', () => {
  it('routes send/response through a user-supplied transport', async () => {
    const fake = new FakeTransport();
    const transport = new Transport('ws://unused', 30000, () => fake);
    await transport.connect();

    // connect() opens the graphql-transport-ws handshake.
    expect(JSON.parse(fake.sent[0])).toEqual({ type: 'connection_init' });

    const result = transport.send<{ ping: string }>('query { ping }');
    // The query rides the fake transport as a graphql-transport-ws subscribe.
    expect(JSON.parse(fake.sent[1])).toEqual({
      id: '1',
      type: 'subscribe',
      payload: { query: 'query { ping }' },
    });

    fake.receive(
      JSON.stringify({
        type: 'next',
        id: '1',
        payload: { data: { ping: 'pong' } },
      }),
    );
    fake.receive(JSON.stringify({ type: 'complete', id: '1' }));
    expect(await result).toEqual({ ping: 'pong' });
  });

  it('awaits an async transport factory before sending', async () => {
    const fake = new FakeTransport();
    const transport = new Transport('ws://unused', 30000, async () => fake);
    await transport.connect();

    // Exercise send/receive so the assertion fails if the factory promise
    // wasn't awaited (the returned transport must be wired up before sending).
    const result = transport.send<{ ping: string }>('query { ping }');
    expect(JSON.parse(fake.sent[1])).toEqual({
      id: '1',
      type: 'subscribe',
      payload: { query: 'query { ping }' },
    });
    fake.receive(
      JSON.stringify({
        type: 'next',
        id: '1',
        payload: { data: { ping: 'pong' } },
      }),
    );
    fake.receive(JSON.stringify({ type: 'complete', id: '1' }));
    expect(await result).toEqual({ ping: 'pong' });
  });

  it('broadcasts every frame to onMessage subscribers, including pushes', async () => {
    const fake = new FakeTransport();
    const transport = new Transport('ws://unused', 30000, () => fake);
    await transport.connect();

    const seen: string[] = [];
    transport.onMessage((m) => seen.push(m));

    // A server-pushed frame with no pending operation still reaches subscribers.
    fake.receive('{"push":1}');

    // A request/response frame is both routed to the operation and broadcast.
    const result = transport.send('query { ping }');
    const next = JSON.stringify({
      type: 'next',
      id: '1',
      payload: { data: { ping: 'ok' } },
    });
    const complete = JSON.stringify({ type: 'complete', id: '1' });
    fake.receive(next);
    fake.receive(complete);
    await result;

    expect(seen).toEqual(['{"push":1}', next, complete]);
  });

  it('consumes connection_ack without broadcasting it', async () => {
    const fake = new FakeTransport();
    const transport = new Transport('ws://unused', 30000, () => fake);
    await transport.connect();

    const seen: string[] = [];
    transport.onMessage((m) => seen.push(m));

    fake.receive(JSON.stringify({ type: 'connection_ack' }));
    fake.receive('{"push":1}');

    expect(seen).toEqual(['{"push":1}']);
  });

  it('unsubscribe stops delivery', async () => {
    const fake = new FakeTransport();
    const transport = new Transport('ws://unused', 30000, () => fake);
    await transport.connect();

    const seen: string[] = [];
    const off = transport.onMessage((m) => seen.push(m));
    fake.receive('{"n":1}');
    off();
    fake.receive('{"n":2}');

    expect(seen).toEqual(['{"n":1}']);
  });

  it("is wired through Browserless.connect → page.on('message')", async () => {
    const fake = new FakeTransport();
    const browser = Browserless.connect({
      browserWSEndpoint: 'ws://unused',
      transport: () => fake,
    });
    const page = await browser.newPage();

    const seen: string[] = [];
    page.on('message', (m) => seen.push(m));

    fake.receive('{"push":true}');
    expect(seen).toEqual(['{"push":true}']);

    // After close the page detaches from the transport.
    await page.close();
    fake.receive('{"push":false}');
    expect(seen).toEqual(['{"push":true}']);
  });
});
