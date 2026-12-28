import { describe, expect, it, vi } from 'vitest';
import { Page } from './page.js';
import { Transport } from './transport.js';

it.each([
  [30000, [], undefined, 35000],
  [30000, [45000], undefined, 50000],
  [60000, [5000], undefined, 65000],
  [30000, [45000], 3000, 8000],
  [0, [45000], undefined, 0],
  [30000, [45000, 40000], undefined, 45000],
  ...[null, 0, -1, Infinity, '45000', new Error('rejected')].map(
    (invalid) => [30000, [45000, invalid], undefined, 50000] as const,
  ),
] as const)(
  'resolves the deadline with connect=%s, preferences=%j, override=%s',
  async (connect, responses, override, expected) => {
    const transport = new Transport(undefined, connect);
    const send = vi.spyOn(transport, 'send').mockResolvedValue({});
    const page = new Page(transport);
    for (const response of responses) {
      if (response instanceof Error) {
        send.mockRejectedValueOnce(response);
        await expect(page.preferences({ timeout: 45000 })).rejects.toBe(
          response,
        );
      } else {
        send.mockResolvedValueOnce({ preferences: { timeout: response } });
        await page.preferences({ timeout: 45000 });
      }
      expect(send.mock.lastCall?.[2]).toBe(50000);
    }

    await page.waitForSelector('#missing', { timeout: override });
    expect(send.mock.lastCall?.[2]).toBe(expected);
    expect(send.mock.lastCall?.[1]?.timeout).toBe(override);
    expect(
      send.mock.calls.filter(([query]) => query.includes('preferences')),
    ).toHaveLength(responses.length);
  },
);

it('extends content but leaves untimed operations at the transport default', async () => {
  const transport = new Transport(undefined);
  const send = vi.spyOn(transport, 'send').mockResolvedValue({});
  const page = new Page(transport);
  send.mockResolvedValueOnce({ preferences: { timeout: 45000 } });
  await page.preferences({ timeout: 45000 });
  send.mockResolvedValueOnce({ html: { html: '' } });
  await page.content();
  expect(send.mock.lastCall?.[2]).toBe(50000);
  await page.authenticate('u', 'p');
  expect(send.mock.lastCall?.[2]).toBeUndefined();
});

describe('solve() without its own timeout', () => {
  // The server only limits a solve by the `timeout` sent with it.
  it.each([
    { connect: 15000, sent: 20000, deadline: 25000 },
    { connect: 30000, sent: 35000, deadline: 40000 },
    { connect: 60000, sent: 65000, deadline: 70000 },
    { connect: 15000, session: 45000, sent: 50000, deadline: 55000 },
    { connect: 15000, session: 5000, sent: 20000, deadline: 25000 },
    { connect: 15000, options: { timeout: 8000 }, sent: 8000, deadline: 13000 },
    { connect: 15000, options: { timeout: 0 }, sent: 0, deadline: 0 },
    { connect: 0, sent: undefined, deadline: 0 },
    { connect: 0, session: 45000, sent: undefined, deadline: 0 },
    // A larger limit would overflow the server's timer and fire at once.
    { connect: 3e9, sent: 2147483647, deadline: 2147488647 },
  ])(
    'connect=$connect session=$session options=$options sends $sent',
    async ({ connect, session, options, sent, deadline }) => {
      const transport = new Transport(undefined, connect);
      const send = vi.spyOn(transport, 'send').mockResolvedValue({});
      const page = new Page(transport);
      if (session !== undefined) {
        send.mockResolvedValueOnce({ preferences: { timeout: session } });
        await page.preferences({ timeout: session });
      }

      await page.solve(options);

      expect(send.mock.lastCall?.[1]?.timeout).toBe(sent);
      expect(send.mock.lastCall?.[2]).toBe(deadline);
    },
  );

  it('leaves other operations alone', async () => {
    const transport = new Transport(undefined, 15000);
    const send = vi.spyOn(transport, 'send').mockResolvedValue({});
    const page = new Page(transport);

    await page.waitForSelector('#missing');
    expect(send.mock.lastCall?.[1]).not.toHaveProperty('timeout');
    await page.solveImageCaptcha({
      captchaSelector: '#captcha',
      inputSelector: '#input',
    });
    expect(send.mock.lastCall?.[1]).not.toHaveProperty('timeout');
  });
});
