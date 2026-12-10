import { describe, expect, it, vi } from 'vitest';
import { Page } from './page.js';
import { ConnectionError, TimeoutError } from './errors.js';
import { Transport, type Subscriber } from './transport.js';

function fixture() {
  let subscriber!: Subscriber;
  const transport = {
    closed: false,
    onMessage: () => () => {},
    operationTimeout: (timeout?: number) => timeout ?? 1000,
    subscribe: vi.fn(async (_query, _variables, handlers: Subscriber) => {
      subscriber = handlers;
      return vi.fn();
    }),
    send: vi.fn(async () => ({
      liveURL: { liveURLId: 'link', liveURL: 'https://example.com/live' },
    })),
    close: vi.fn(),
  };
  return {
    page: new Page(transport as unknown as Transport),
    transport,
    event: (reason: string, liveURLId = 'link') =>
      subscriber.next({ liveComplete: { liveURLId, reason } }),
    error: () => subscriber.error(new ConnectionError('disconnected')),
    complete: () => subscriber.complete(),
  };
}

describe('Live URL handoffs', () => {
  it('rejects both handoffs when the stream ends during a re-mint', async () => {
    const { page, transport, complete, event } = fixture();
    await page.liveURL();
    const oldWait = expect(
      page.waitForLiveComplete({ timeout: 0 }),
    ).rejects.toBeInstanceOf(ConnectionError);
    transport.send.mockImplementationOnce(async () => {
      complete();
      return {
        liveURL: { liveURLId: 'link', liveURL: 'https://example.com/live' },
      };
    });
    await page.liveURL();
    await oldWait;
    const retry = page.waitForLiveComplete();
    await page.liveURL();
    event('userDone');
    expect((await retry).reason).toBe('userDone');
    await page.close();
  });

  it('subscribes before minting, forwards instructions, and retains early completion', async () => {
    const { page, transport, event } = fixture();
    transport.send.mockImplementationOnce(async () => {
      expect(transport.subscribe).toHaveBeenCalledOnce();
      event('userDone');
      return {
        liveURL: { liveURLId: 'link', liveURL: 'https://example.com/live' },
      };
    });
    const listener = vi.fn();
    page.on('liveComplete', listener);
    await page.liveURL({ instructions: 'Sign in' });
    expect(transport.send.mock.calls[0][1]).toMatchObject({
      instructions: 'Sign in',
    });
    expect(await page.waitForLiveComplete()).toEqual({
      liveURLId: 'link',
      reason: 'userDone',
    });
    expect(listener).toHaveBeenCalledOnce();
    expect(transport.subscribe).toHaveBeenCalledOnce();
    await page.close();
  });

  it('routes old completion to the old wait when re-minting reuses the ID', async () => {
    const { page, transport, event } = fixture();
    await page.liveURL();
    const oldWait = page.waitForLiveComplete();
    transport.send.mockImplementationOnce(async () => {
      event('closed');
      event('timeout');
      return {
        liveURL: { liveURLId: 'link', liveURL: 'https://example.com/live' },
      };
    });
    await page.liveURL();
    expect((await oldWait).reason).toBe('closed');
    expect((await page.waitForLiveComplete()).reason).toBe('timeout');
    await page.close();
  });

  it('does not discard a new completion when the previous handoff already ended', async () => {
    const { page, transport, event } = fixture();
    await page.liveURL();
    event('viewerDisconnected');
    transport.send.mockImplementationOnce(async () => {
      event('closed');
      return {
        liveURL: { liveURLId: 'link', liveURL: 'https://example.com/live' },
      };
    });
    await page.liveURL();
    expect((await page.waitForLiveComplete()).reason).toBe('closed');
    await page.close();
  });

  it('allows waiting before mint and independent timeouts without losing completion', async () => {
    const { page, event } = fixture();
    const wait = page.waitForLiveComplete({ timeout: 0 });
    await page.liveURL();
    await expect(
      page.waitForLiveComplete({ timeout: 5 }),
    ).rejects.toBeInstanceOf(TimeoutError);
    event('userFailed');
    expect((await wait).reason).toBe('userFailed');
    expect((await page.waitForLiveComplete()).reason).toBe('userFailed');
    await page.close();
  });

  it.each(['disconnect', 'close', 'subscription failure'])(
    'rejects waits on %s',
    async (kind) => {
      const { page, transport, error } = fixture();
      if (kind === 'subscription failure')
        transport.subscribe.mockRejectedValueOnce(
          new ConnectionError('unsupported'),
        );
      const wait = page.waitForLiveComplete({ timeout: 0 });
      const assertion = expect(wait).rejects.toBeInstanceOf(ConnectionError);
      await Promise.resolve();
      if (kind === 'disconnect') error();
      if (kind === 'close') await page.close();
      await assertion;
      await page.close();
    },
  );
});

it.each(['event', 'close'])(
  'retains older waits after multiple re-mints: %s',
  async (end) => {
    const { page, transport, event } = fixture();
    const waits = [];
    for (const id of ['first', 'second', 'third']) {
      transport.send.mockResolvedValueOnce({
        liveURL: { liveURLId: id, liveURL: 'https://example.com/live' },
      });
      await page.liveURL();
      waits.push(page.waitForLiveComplete({ timeout: 0 }));
    }
    if (end === 'close') {
      const results = Promise.allSettled(waits);
      await page.close();
      expect(
        (await results).every(
          (result) =>
            result.status === 'rejected' &&
            result.reason instanceof ConnectionError,
        ),
      ).toBe(true);
    } else {
      event('userDone', 'second');
      event('closed', 'first');
      event('timeout', 'third');
      expect((await Promise.all(waits)).map(({ reason }) => reason)).toEqual([
        'closed',
        'userDone',
        'timeout',
      ]);
      await page.close();
    }
  },
);

it('retries a failed subscription and lets listener removal stop rejected handoffs', async () => {
  const { page, transport, error, event } = fixture();
  const listener = vi.fn();
  page.on('liveComplete', listener);
  await page.liveURL();
  const failed = expect(page.waitForLiveComplete()).rejects.toBeInstanceOf(
    ConnectionError,
  );
  error();
  await failed;
  page.on('liveComplete', listener);
  await Promise.resolve();
  page.removeAllListeners('liveComplete');
  const handle = await transport.subscribe.mock.results.at(-1)!.value;
  expect(handle).toHaveBeenCalledOnce();
  const retry = page.waitForLiveComplete();
  await page.liveURL();
  event('userDone');
  expect((await retry).reason).toBe('userDone');
  await page.close();
});

it.each(['none', 'once', 'off'])(
  'stops an idle completion stream with %s listeners',
  async (kind) => {
    const { page, transport, event } = fixture();
    const listener = vi.fn();
    if (kind === 'once') page.once('liveComplete', listener);
    if (kind === 'off') page.on('liveComplete', listener);
    await page.liveURL();
    const unsubscribe = await transport.subscribe.mock.results[0].value;
    event('userDone');
    if (kind === 'off') {
      expect(unsubscribe).not.toHaveBeenCalled();
      page.off('liveComplete', listener);
    }
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect((await page.waitForLiveComplete()).reason).toBe('userDone');
    expect(transport.subscribe).toHaveBeenCalledOnce();
    await page.liveURL();
    expect(transport.subscribe).toHaveBeenCalledTimes(2);
    event('closed');
    expect((await page.waitForLiveComplete()).reason).toBe('closed');
    await page.close();
  },
);

it('ignores unrelated completion before subscription startup returns', async () => {
  const { page, transport, event } = fixture();
  const subscribe = transport.subscribe.getMockImplementation()!;
  transport.subscribe.mockImplementationOnce(async (...args) => {
    const unsubscribe = await subscribe(...args);
    event('userDone');
    return unsubscribe;
  });
  await expect(page.waitForLiveComplete({ timeout: 5 })).rejects.toBeInstanceOf(
    TimeoutError,
  );
  await Promise.resolve();
  const unsubscribe = await transport.subscribe.mock.results[0].value;
  expect(unsubscribe).toHaveBeenCalledOnce();
  await page.close();
});

it('releases the last pre-mint wait and starts a fresh handoff later', async () => {
  const { page, transport, event } = fixture();
  await expect(page.waitForLiveComplete({ timeout: 5 })).rejects.toBeInstanceOf(
    TimeoutError,
  );
  const unsubscribe = await transport.subscribe.mock.results[0].value;
  expect(unsubscribe).toHaveBeenCalledOnce();
  await page.liveURL();
  expect(transport.subscribe).toHaveBeenCalledTimes(2);
  event('userDone');
  expect((await page.waitForLiveComplete()).reason).toBe('userDone');
  await page.close();
});

it('keeps the pre-mint stream while another wait remains', async () => {
  const { page, transport, event } = fixture();
  const waiting = page.waitForLiveComplete({ timeout: 0 });
  await expect(page.waitForLiveComplete({ timeout: 5 })).rejects.toBeInstanceOf(
    TimeoutError,
  );
  const unsubscribe = await transport.subscribe.mock.results[0].value;
  expect(unsubscribe).not.toHaveBeenCalled();
  await page.liveURL();
  event('userDone');
  expect((await waiting).reason).toBe('userDone');
  expect(transport.subscribe).toHaveBeenCalledOnce();
  await page.close();
});

it('releases a subscription that starts after the last pre-mint wait timed out', async () => {
  const { page, transport } = fixture();
  const unsubscribe = vi.fn();
  let ready!: () => void;
  transport.subscribe.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        ready = () => resolve(unsubscribe);
      }),
  );
  await expect(page.waitForLiveComplete({ timeout: 5 })).rejects.toBeInstanceOf(
    TimeoutError,
  );
  ready();
  await Promise.resolve();
  expect(unsubscribe).toHaveBeenCalledOnce();
  await page.close();
});

it.each([false, true])(
  'matches early completion to the minted ID (matching event: %s)',
  async (matching) => {
    const { page, transport, event } = fixture();
    transport.send.mockImplementationOnce(async () => {
      event('userDone', 'unrelated');
      if (matching) event('closed', 'link');
      return {
        liveURL: { liveURLId: 'link', liveURL: 'https://example.com/live' },
      };
    });
    await page.liveURL();
    if (!matching) {
      await expect(
        page.waitForLiveComplete({ timeout: 5 }),
      ).rejects.toBeInstanceOf(TimeoutError);
      event('closed');
    }
    expect(await page.waitForLiveComplete()).toEqual({
      liveURLId: 'link',
      reason: 'closed',
    });
    await page.close();
  },
);

it('does not apply the operation timeout to a default handoff wait', async () => {
  const { page, transport, event } = fixture();
  transport.operationTimeout = () => 1;
  await page.liveURL();
  const [completion] = await Promise.all([
    page.waitForLiveComplete(),
    new Promise<void>((resolve) =>
      setTimeout(() => {
        event('userDone');
        resolve();
      }, 10),
    ),
  ]);
  expect(completion.reason).toBe('userDone');
  await page.close();
});
