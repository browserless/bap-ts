import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildSchema, parse, validate } from 'graphql';
import { WebSocketServer, type WebSocket } from 'ws';
import { buildOperation } from './graphql/builder.js';
import { SUBSCRIPTIONS } from './graphql/subscriptions.js';
import { Transport } from './transport.js';
import { Page } from './page.js';

// ── A mock graphql-transport-ws server ─────────────────────────────
//
// Speaks just enough of the protocol to drive the client: acks the handshake,
// records subscribe/complete traffic, and pushes a canned value per subscribe.

interface MockServer {
  url: string;
  subscribeCount: () => number;
  completeCount: () => number;
  /** Push a `next` value to the most recent subscription for `field`. */
  push: (field: string, value: unknown) => void;
  /** Send a server-side `complete` for the most recent subscription for `field`. */
  completeStream: (field: string) => void;
  /** Forcibly terminate all client sockets (simulate an unexpected drop). */
  drop: () => void;
  close: () => Promise<void>;
}

const CONSOLE_PAYLOAD = {
  type: 'log',
  text: 'hello',
  args: ['"hello"'],
  location: { url: null, lineNumber: null, columnNumber: null },
  timestamp: 123,
};

async function startMockServer(): Promise<MockServer> {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((r) => wss.once('listening', r));
  const port = (wss.address() as { port: number }).port;

  let subscribes = 0;
  let completes = 0;
  // field name → { id, socket } of the most recent subscription for that field.
  const active = new Map<string, { id: string; socket: WebSocket }>();

  wss.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'connection_init') {
        socket.send(JSON.stringify({ type: 'connection_ack' }));
        return;
      }
      if (msg.type === 'subscribe') {
        subscribes++;
        const field = (msg.payload.query as string).match(
          /\b(console|request|response)\b/,
        )?.[1];
        if (field) active.set(field, { id: msg.id, socket });
        return;
      }
      if (msg.type === 'complete') {
        completes++;
        return;
      }
    });
  });

  return {
    url: `ws://127.0.0.1:${port}`,
    subscribeCount: () => subscribes,
    completeCount: () => completes,
    push: (field, value) => {
      const sub = active.get(field);
      if (!sub) throw new Error(`no active subscription for ${field}`);
      sub.socket.send(
        JSON.stringify({
          id: sub.id,
          type: 'next',
          payload: { data: { [field]: value } },
        }),
      );
    },
    completeStream: (field) => {
      const sub = active.get(field);
      if (!sub) throw new Error(`no active subscription for ${field}`);
      active.delete(field);
      sub.socket.send(JSON.stringify({ id: sub.id, type: 'complete' }));
    },
    drop: () => wss.clients.forEach((c) => c.terminate()),
    close: () =>
      new Promise<void>((r) => {
        wss.clients.forEach((c) => c.terminate());
        wss.close(() => r());
      }),
  };
}

/**
 * A mock server that acks the handshake, then replies to every `subscribe`
 * with the frames `respond` returns for that operation id — the surface a
 * query/mutation exercises (single `next` + `complete`, or an `error` frame).
 */
async function startRequestServer(
  respond: (id: string) => Array<Record<string, unknown>>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((r) => wss.once('listening', r));
  const port = (wss.address() as { port: number }).port;

  wss.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'connection_init') {
        socket.send(JSON.stringify({ type: 'connection_ack' }));
        return;
      }
      if (msg.type === 'subscribe') {
        for (const frame of respond(msg.id)) socket.send(JSON.stringify(frame));
      }
    });
  });

  return {
    url: `ws://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((r) => {
        wss.clients.forEach((c) => c.terminate());
        wss.close(() => r());
      }),
  };
}

/** Poll `predicate` until true or the deadline elapses. */
async function waitFor(
  predicate: () => boolean,
  timeout = 2000,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeout) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

// ── Schema validity of the generated subscription documents ────────

const schema = buildSchema(
  readFileSync(resolve(import.meta.dirname, 'mutations.graphql'), 'utf-8'),
);

describe('generated subscription documents', () => {
  for (const [event, spec] of Object.entries(SUBSCRIPTIONS)) {
    it(`${event} builds a schema-valid subscription`, () => {
      const { query } = buildOperation(
        event,
        null,
        spec.fields,
        spec.argTypes,
        'subscription',
      );
      const errors = validate(schema, parse(query));
      expect(
        errors,
        `invalid:\n${query}\n${errors.map((e) => e.message).join('\n')}`,
      ).toHaveLength(0);
    });
  }

  it('omits the expensive response body from the default selection', () => {
    expect(SUBSCRIPTIONS.response.fields).not.toContain('body');
    // Unsupported on older BQL schemas — selecting it would kill the stream.
    expect(SUBSCRIPTIONS.response.fields).not.toContain('base64Encoded');
  });
});

// ── Transport requests (query/mutation over graphql-transport-ws) ──

describe('Transport requests', () => {
  let server: { url: string; close: () => Promise<void> };
  afterEach(() => server?.close());

  it('resolves a query with its data on next + complete', async () => {
    server = await startRequestServer((id) => [
      { id, type: 'next', payload: { data: { goto: { status: 200 } } } },
      { id, type: 'complete' },
    ]);
    const transport = new Transport(server.url);
    await transport.connect();

    const data = await transport.send<{ goto: { status: number } }>(
      'mutation { goto(url: "https://example.com") { status } }',
    );
    expect(data.goto.status).toBe(200);
    transport.close();
  });

  it('rejects on a pre-execution error frame', async () => {
    server = await startRequestServer((id) => [
      { id, type: 'error', payload: [{ message: 'bad query' }] },
    ]);
    const transport = new Transport(server.url);
    await transport.connect();

    await expect(transport.send('mutation { nope }')).rejects.toThrow(
      'bad query',
    );
    transport.close();
  });

  it('rejects when the result carries GraphQL errors', async () => {
    server = await startRequestServer((id) => [
      {
        id,
        type: 'next',
        payload: { data: null, errors: [{ message: 'boom' }] },
      },
      { id, type: 'complete' },
    ]);
    const transport = new Transport(server.url);
    await transport.connect();

    await expect(transport.send('mutation { boom }')).rejects.toThrow('boom');
    transport.close();
  });
});

// ── Transport subscriptions ────────────────────────────────────────

describe('Transport subscriptions', () => {
  let server: MockServer;
  afterEach(() => server?.close());

  it('completes the handshake and streams next values', async () => {
    server = await startMockServer();
    const transport = new Transport(server.url);
    await transport.connect();

    const received: unknown[] = [];
    const { query } = buildOperation(
      'console',
      null,
      SUBSCRIPTIONS.console.fields,
      SUBSCRIPTIONS.console.argTypes,
      'subscription',
    );
    await transport.subscribe(
      query,
      {},
      {
        next: (data) => received.push(data.console),
        error: () => {},
        complete: () => {},
      },
    );

    await waitFor(() => server.subscribeCount() === 1);
    server.push('console', CONSOLE_PAYLOAD);
    await waitFor(() => received.length === 1);
    expect(received[0]).toMatchObject({ type: 'log', text: 'hello' });

    transport.close();
  });

  it('the unsubscribe function sends a complete for just that stream', async () => {
    server = await startMockServer();
    const transport = new Transport(server.url);
    await transport.connect();
    const unsubscribe = await transport.subscribe(
      'subscription { console { text } }',
      {},
      {
        next: () => {},
        error: () => {},
        complete: () => {},
      },
    );
    await waitFor(() => server.subscribeCount() === 1);
    unsubscribe();
    await waitFor(() => server.completeCount() === 1);
    transport.close();
  });

  it('surfaces an unexpected socket close as an error to subscribers', async () => {
    server = await startMockServer();
    const transport = new Transport(server.url);
    await transport.connect();
    let error: Error | undefined;
    await transport.subscribe(
      'subscription { console { text } }',
      {},
      {
        next: () => {},
        error: (e) => (error = e),
        complete: () => {},
      },
    );
    await waitFor(() => server.subscribeCount() === 1);
    server.drop();
    await waitFor(() => error !== undefined);
    expect(error?.message).toContain('closed');
  });
});

// ── Page event API (lazy subscription lifecycle) ───────────────────

describe('Page events', () => {
  let server: MockServer;
  let transport: Transport;
  let page: Page;

  beforeEach(async () => {
    server = await startMockServer();
    transport = new Transport(server.url);
    await transport.connect();
    page = new Page(transport);
  });

  afterEach(async () => {
    await page.close();
    await server.close();
  });

  it('does not subscribe until the first listener attaches', async () => {
    await new Promise((r) => setTimeout(r, 50));
    expect(server.subscribeCount()).toBe(0);
  });

  it('opens a subscription on first listen and delivers events', async () => {
    const seen: Array<{ text: string | null }> = [];
    page.on('console', (msg) => seen.push({ text: msg.text }));
    await waitFor(() => server.subscribeCount() === 1);
    server.push('console', CONSOLE_PAYLOAD);
    await waitFor(() => seen.length === 1);
    expect(seen[0].text).toBe('hello');
  });

  it('shares one subscription across multiple listeners', async () => {
    page.on('console', () => {});
    page.on('console', () => {});
    await waitFor(() => server.subscribeCount() === 1);
    await new Promise((r) => setTimeout(r, 50));
    expect(server.subscribeCount()).toBe(1);
  });

  it('closes the subscription when the last listener is removed', async () => {
    const a = () => {};
    const b = () => {};
    page.on('console', a);
    page.on('console', b);
    await waitFor(() => server.subscribeCount() === 1);
    page.off('console', a);
    await new Promise((r) => setTimeout(r, 50));
    expect(server.completeCount()).toBe(0);
    page.off('console', b);
    await waitFor(() => server.completeCount() === 1);
  });

  it('once() delivers a single event then unsubscribes', async () => {
    let count = 0;
    page.once('console', () => count++);
    await waitFor(() => server.subscribeCount() === 1);
    server.push('console', CONSOLE_PAYLOAD);
    await waitFor(() => count === 1);
    await waitFor(() => server.completeCount() === 1);
    server.push('console', CONSOLE_PAYLOAD);
    await new Promise((r) => setTimeout(r, 50));
    expect(count).toBe(1);
  });

  it('opens independent subscriptions for distinct events', async () => {
    page.on('console', () => {});
    page.on('request', () => {});
    page.on('response', () => {});
    await waitFor(() => server.subscribeCount() === 3);
  });

  it('reopens the stream after a server-side complete leaves listeners attached', async () => {
    page.on('console', () => {});
    await waitFor(() => server.subscribeCount() === 1);

    // Server terminates the stream while a listener is still attached; the
    // stale unsubscribe entry must be cleared so the stream can reopen.
    server.completeStream('console');
    await new Promise((r) => setTimeout(r, 50));

    page.on('console', () => {});
    await waitFor(() => server.subscribeCount() === 2);
  });
});
