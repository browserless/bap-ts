import { expect, it, vi } from 'vitest';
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
