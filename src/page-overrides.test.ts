import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ElementHandle } from './element-handle.js';
import { BrowserQLError } from './errors.js';
import { Page } from './page.js';
import { readTextFile as readBrowserTextFile } from './platform.browser.js';
import { Transport } from './transport.js';

interface ExecuteCall {
  mutationName: string;
  args: Record<string, unknown> | null;
  responseType: string;
  timeout?: number;
  optIn?: readonly string[];
}

class RecordingPage extends Page {
  calls: ExecuteCall[] = [];
  /** Value `execute` resolves with, for overrides that reshape the result. */
  result: unknown = {};

  constructor() {
    super(new Transport(undefined));
  }

  protected override async execute<T>(
    mutationName: string,
    args: Record<string, unknown> | null,
    responseType: string,
    timeout?: number,
    optIn?: readonly string[],
  ): Promise<T> {
    this.calls.push({ mutationName, args, responseType, timeout, optIn });
    return this.result as T;
  }
}

describe('Page goto override', () => {
  it('keeps the default response selection compatible with older BQL schemas', async () => {
    const page = new RecordingPage();

    await page.goto('https://example.com', { timeout: 500 });

    expect(page.calls[0]).toEqual({
      mutationName: 'goto',
      args: { url: 'https://example.com', timeout: 500 },
      responseType: 'HTTPResponse',
      timeout: 5500,
      optIn: undefined,
    });
  });

  it('opts into remote response metadata without sending a GraphQL argument', async () => {
    const page = new RecordingPage();

    await page.goto('https://example.com', {
      remoteResponseMetadata: true,
      waitUntil: 'load',
    });

    expect(page.calls[0]).toEqual({
      mutationName: 'goto',
      args: { url: 'https://example.com', waitUntil: 'load' },
      responseType: 'HTTPResponse',
      timeout: 35000,
      optIn: ['remoteMetadata'],
    });
  });
});

describe('Page click override', () => {
  it('keeps plain clicks compatible with older BQL schemas', async () => {
    const page = new RecordingPage();

    await page.click('#go');

    expect(page.calls).toEqual([
      {
        mutationName: 'click',
        args: { selector: '#go' },
        responseType: 'ClickResponse',
        timeout: 35000,
        optIn: undefined,
      },
    ]);
  });

  it('selects navigation only when waitUntil is supplied', async () => {
    const page = new RecordingPage();

    await page.click('#go', { waitUntil: 'load', timeout: 1000 });

    expect(page.calls).toEqual([
      {
        mutationName: 'click',
        args: { selector: '#go', waitUntil: 'load', timeout: 1000 },
        responseType: 'ClickResponse',
        timeout: 6000,
        optIn: ['navigation'],
      },
    ]);
  });

  it('inherits the navigation opt-in through ElementHandle.click', async () => {
    const page = new RecordingPage();
    const handle = new ElementHandle(page, '#go', {});

    await handle.click({ waitUntil: 'load' });

    expect(page.calls[0]).toMatchObject({
      mutationName: 'click',
      args: { selector: '#go', waitUntil: 'load' },
      optIn: ['navigation'],
    });
  });
});

describe('Page response override', () => {
  // The client-only flags must never reach the GraphQL args; each maps to an
  // opt-in group instead. `bodyEncoding` implies `body` — the flag describes a
  // body the caller has to have asked for to be able to read.
  it.each([
    ['leaves bodies out of the default selection', {}, undefined],
    ['opts into bodies', { body: true }, ['body']],
    // `bodyEncoding` pulls in `body` through OPTIONAL_FIELDS, not through an
    // extra group added here — see the selection assertion in page.test.ts.
    [
      'treats the body-encoding flag as implying the body',
      { bodyEncoding: true },
      ['bodyEncoding'],
    ],
  ])('%s', async (_name, flags, optIn) => {
    const page = new RecordingPage();
    page.result = [];

    await page.response({ ...flags, wait: false });

    expect(page.calls[0]).toEqual({
      mutationName: 'response',
      args: { wait: false },
      responseType: 'ResponseResponse',
      timeout: 35000,
      optIn,
    });
  });
});

describe('Page querySelector overrides', () => {
  it('leaves serialized HTML out of the default selection', async () => {
    const page = new RecordingPage();
    page.result = { id: 'main' };

    await page.$('#main');

    expect(page.calls[0]).toEqual({
      mutationName: 'querySelector',
      args: { selector: '#main' },
      responseType: 'QuerySelectorResponse',
      timeout: 35000,
      optIn: undefined,
    });
  });

  it('opts into innerHTML/outerHTML without sending a GraphQL argument', async () => {
    const page = new RecordingPage();
    page.result = { id: 'main', innerHTML: '<b>hi</b>', outerHTML: '<div/>' };

    const element = await page.$('#main', { html: true, timeout: 500 });

    expect(page.calls[0]).toEqual({
      mutationName: 'querySelector',
      args: { selector: '#main', timeout: 500 },
      responseType: 'QuerySelectorResponse',
      timeout: 5500,
      optIn: ['html'],
    });
    expect(element!.innerHTML).toBe('<b>hi</b>');
    expect(element!.outerHTML).toBe('<div/>');
  });

  it('$$ carries the opt-in through to every handle', async () => {
    const page = new RecordingPage();
    page.result = [{ innerHTML: 'a' }, { innerHTML: 'b' }];

    const elements = await page.$$('li', { html: true });

    expect(page.calls[0]!.optIn).toEqual(['html']);
    expect(elements.map((e) => e.innerHTML)).toEqual(['a', 'b']);
  });

  it.each([null, []])(
    'returns no handles for an empty response %j',
    async (result) => {
      const page = new RecordingPage();
      page.result = result;

      expect(await page.$$('li')).toEqual([]);
    },
  );

  it('forwards the opt-in through a scoped query on a handle', async () => {
    const page = new RecordingPage();
    page.result = { id: 'row', innerHTML: 'cell' };

    // Otherwise the error thrown by the getters names an opt-in that scoped
    // queries have no way to pass.
    const row = await page.$('#row', { html: true });
    const cell = await row!.$('td', { html: true });

    expect(page.calls[1]).toEqual({
      mutationName: 'querySelector',
      args: { selector: expect.any(String) },
      responseType: 'QuerySelectorResponse',
      timeout: 35000,
      optIn: ['html'],
    });
    expect(cell!.innerHTML).toBe('cell');
  });

  it.each([
    '[data-name="a\\\"b"]',
    'document.querySelectorAll(".match")',
    '[data-name="\ud800"]',
    '[data-name="\udfff"]',
    `[data-name="${'a\\\"b'.repeat(1024)}"]`,
  ])(
    'indexes the matching set and scopes descendants for %s',
    async (selector) => {
      const page = new RecordingPage();
      page.result = [{}, {}, {}];
      const handles = await page.$$(selector);
      const descendants = [{}, {}];
      const matches = [
        {},
        {
          querySelector: (css: string) => {
            expect(css).toBe('.child');
            return descendants[0];
          },
          querySelectorAll: (css: string) => {
            expect(css).toBe('.child');
            return descendants;
          },
        },
        {},
      ];
      const document = {
        querySelectorAll: (css: string) => {
          if (
            (css === selector && !css.startsWith('document.')) ||
            css === '.match'
          )
            return matches;
          throw new SyntaxError('Not CSS');
        },
        querySelector: () => {
          throw new SyntaxError('Not CSS');
        },
      };
      // BrowserQL embeds selectors in a quoted JS argument and escapes only
      // double quotes. Existing backslashes must not be consumed at that layer.
      const resolve = (expression: string) =>
        new Function(
          'document',
          `return eval("${expression.replace(/"/g, '\\"')}");`,
        )(document);
      expect(resolve(handles[1].selector)).toBe(matches[1]);
      expect(resolve(handles[2].selector)).toBe(matches[2]);
      await handles[1].click();
      expect(resolve(page.calls.at(-1)!.args!.selector as string)).toBe(
        matches[1],
      );
      page.result = {};
      const child = await handles[1].$('.child');
      expect(resolve(child!.selector)).toBe(descendants[0]);
      page.result = [{}, {}];
      const children = await handles[1].$$('.child');
      expect(resolve(children[1].selector)).toBe(descendants[1]);
    },
  );

  it('explains the opt-in instead of reporting unrequested HTML as absent', async () => {
    const page = new RecordingPage();
    page.result = { id: 'main' };

    const element = await page.$('#main');

    expect(() => element!.innerHTML).toThrow(/pass \{ html: true \}/);
    expect(() => element!.outerHTML).toThrow(/pass \{ html: true \}/);
    // Callers branch on `code`, not on the message.
    const error = (() => {
      try {
        return element!.innerHTML;
      } catch (e) {
        return e as BrowserQLError;
      }
    })();
    expect(error).toBeInstanceOf(BrowserQLError);
    expect((error as BrowserQLError).code).toBe('BQL');
    // Only the opt-in fields guard; the always-selected ones read as before.
    expect(() => element!.className).not.toThrow();
    expect(element!.id).toBe('main');
  });
});

describe('transport cushion for server-side timeouts', () => {
  it.each([500, 0, -1])(
    'preserves selector opt-ins and timeout %s',
    async (timeout) => {
      const page = new RecordingPage();
      page.result = [];

      await page.$('li', { html: true, timeout });
      await page.$$('li', { html: true, timeout });
      await page.response({ body: true, timeout });

      expect(page.calls.map((call) => call.timeout)).toEqual(
        Array(3).fill(timeout > 0 ? timeout + 5000 : timeout),
      );
      expect(page.calls.map((call) => call.args?.timeout)).toEqual(
        Array(3).fill(timeout),
      );
      expect(page.calls.map((call) => call.optIn)).toEqual([
        ['html'],
        ['html'],
        ['body'],
      ]);
    },
  );

  // Every operation that carries a server-side `timeout` waits on the server
  // for as long as the transport waits for the server. Without a gap the two
  // timers expire together and the server's typed error — the one that says
  // what actually went wrong — is replaced by a bare client timeout about half
  // the time. These assert the gap exists wherever the argument does.
  it('gives goto and waitForSelector the same cushion as waitForEvent', async () => {
    const page = new RecordingPage();

    await page.goto('https://example.com', { timeout: 10000 });
    await page.waitForSelector('#ready', { timeout: 10000 });
    await page.waitForEvent('app:ready', { timeout: 10000 });

    expect(page.calls.map((call) => call.timeout)).toEqual([
      15000, 15000, 15000,
    ]);
  });

  it('cushions a generated operation that takes a timeout', async () => {
    const page = new RecordingPage();

    await page.click('#submit', { timeout: 1000 });

    expect(page.calls[0]?.timeout).toBe(6000);
  });

  it('cushions the hand-written overrides that send a server timeout', async () => {
    const page = new RecordingPage();

    await page.evaluate('1 + 1', { timeout: 1000 });
    await page.waitForRequest({ url: 'https://example.com', timeout: 1000 });

    expect(page.calls.map((call) => call.timeout)).toEqual([6000, 6000]);
    // Both forward `timeout` to the server, which is what earns the cushion.
    expect(page.calls.map((call) => (call.args as any)?.timeout)).toEqual([
      1000, 1000,
    ]);
  });

  it('cushions a timeout-bearing operation that exposes no options', async () => {
    const page = new RecordingPage();

    // `html` and `text` take a server-side timeout but the ergonomic methods
    // expose no options, so neither side is given one and both fall back to the
    // same default — the race, with no caller input to key off.
    await page.content();
    await page.$eval('#title');

    expect(page.calls.map((call) => call.timeout)).toEqual([35000, 35000]);
  });

  it('leaves an operation with no timeout argument alone', async () => {
    const page = new RecordingPage();

    await page.authenticate('user', 'pass');

    expect(page.calls[0]?.timeout).toBe(undefined);
  });

  it('leaves waitForResponse alone, which sends no server timeout', async () => {
    const page = new RecordingPage();

    await page.waitForResponse({ url: 'https://example.com', timeout: 1000 });

    expect((page.calls[0]?.args as any)?.timeout).toBe(undefined);
    expect(page.calls[0]?.timeout).toBe(1000);
  });

  it('preserves an explicit zero, which means no timeout at all', async () => {
    const page = new RecordingPage();

    await page.goto('https://example.com', { timeout: 0 });
    await page.waitForSelector('#ready', { timeout: 0 });

    expect(page.calls.map((call) => call.timeout)).toEqual([0, 0]);
  });
});

describe('Page tag overrides', () => {
  const temporaryDirectories: string[] = [];

  afterEach(async () => {
    await Promise.all(
      temporaryDirectories
        .splice(0)
        .map((directory) => rm(directory, { recursive: true, force: true })),
    );
  });

  async function temporaryFile(name: string, content: string) {
    const directory = await mkdtemp(join(tmpdir(), 'bap-ts-tag-'));
    temporaryDirectories.push(directory);
    const path = join(directory, name);
    await writeFile(path, content, 'utf8');
    return path;
  }

  it('loads script path content, appends sourceURL, and applies the legacy type default', async () => {
    const path = await temporaryFile('injected.js', 'window.injected = true;');
    const page = new RecordingPage();

    await page.addScriptTag({ path, id: 'injected' });

    expect(page.calls).toEqual([
      {
        mutationName: 'addScriptTag',
        args: {
          url: undefined,
          content: `window.injected = true;//# sourceURL=${path}`,
          id: 'injected',
          type: 'text/javascript',
        },
        responseType: 'AddScriptTagResponse',
        timeout: undefined,
      },
    ]);
  });

  it('loads style path content and appends its CSS sourceURL', async () => {
    const path = await temporaryFile('injected.css', 'body { color: red; }');
    const page = new RecordingPage();

    await page.addStyleTag({ path });

    expect(page.calls[0]?.args).toEqual({
      url: undefined,
      content: `body { color: red; }/*# sourceURL=${path}*/`,
    });
  });

  it('neutralizes comment terminators in path sourceURL annotations', async () => {
    const scriptPath = await temporaryFile(
      'line\rbreak\u2028script.js',
      'window.injected = true;',
    );
    const styleDirectory = await mkdtemp(join(tmpdir(), 'bap-ts-tag-'));
    temporaryDirectories.push(styleDirectory);
    const nestedStyleDirectory = join(styleDirectory, 'close-*');
    await mkdir(nestedStyleDirectory);
    const stylePath = join(nestedStyleDirectory, 'style.css');
    await writeFile(stylePath, 'body { color: red; }', 'utf8');
    const page = new RecordingPage();

    await page.addScriptTag({ path: scriptPath });
    await page.addStyleTag({ path: stylePath });

    expect(page.calls[0]?.args.content).toBe(
      `window.injected = true;//# sourceURL=${scriptPath.replace(/[\r\n\u2028\u2029]/g, '')}`,
    );
    expect(page.calls[1]?.args.content).toBe(
      `body { color: red; }/*# sourceURL=${stylePath.replace(/\*\//g, '')}*/`,
    );
  });

  it('requires exactly one script or style content source', async () => {
    const page = new RecordingPage();
    const message =
      'Exactly one of `url`, `path`, or `content` must be specified.';

    await expect(page.addScriptTag()).rejects.toThrow(message);
    await expect(
      page.addScriptTag({ url: 'https://example.com/a.js', content: 'a();' }),
    ).rejects.toThrow(message);
    await expect(page.addStyleTag({ content: '' })).rejects.toThrow(message);
  });

  it('reports that path reads are unsupported in browser builds', async () => {
    await expect(readBrowserTextFile('/tmp/injected.js')).rejects.toThrow(
      'Reading script/style content from a `path` is not supported in the browser',
    );
  });

  it('surfaces missing local tag files before sending a mutation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bap-ts-tag-'));
    temporaryDirectories.push(directory);
    const page = new RecordingPage();

    await expect(
      page.addScriptTag({ path: join(directory, 'missing.js') }),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(page.calls).toHaveLength(0);
  });
});

describe('Page waitForFunction override', () => {
  it('preserves the predicate by default and strips the client-only option', async () => {
    const page = new RecordingPage();
    const predicate = 'async () => window.ready';

    await page.waitForFunction(predicate, {
      polling: 25,
      timeout: 500,
    });

    expect(page.calls[0]).toEqual({
      mutationName: 'waitForFunction',
      args: { fn: predicate, polling: 25, timeout: 500 },
      responseType: 'WaitForFunction',
      timeout: 5500,
    });
  });

  it('wraps async functions only when promise-resolution compatibility is requested', async () => {
    const page = new RecordingPage();
    const predicate = 'async () => window.ready';

    await page.waitForFunction(predicate, {
      completeOnPromiseResolution: true,
    });
    await page.waitForFunction('() => window.ready', {
      completeOnPromiseResolution: true,
    });
    await page.waitForFunction('() => window.asyncReady', {
      completeOnPromiseResolution: true,
    });

    expect(page.calls[0]?.args).toEqual({
      fn: `async () => { await (${predicate})(); return true; }`,
    });
    expect(page.calls[1]?.args).toEqual({ fn: '() => window.ready' });
    expect(page.calls[2]?.args).toEqual({ fn: '() => window.asyncReady' });
  });

  it('keeps the transport alive beyond the default server timeout', async () => {
    const page = new RecordingPage();

    await page.waitForFunction('() => window.ready');
    await page.waitForFunction('() => window.neverReady', { timeout: 0 });

    expect(page.calls[0]?.timeout).toBe(35000);
    expect(page.calls[1]?.timeout).toBe(0);
    expect(page.calls[1]?.args).toEqual({
      fn: '() => window.neverReady',
      timeout: 0,
    });
  });
});

describe('Page waitForEvent override', () => {
  it('keeps the transport alive long enough to receive the server result', async () => {
    const page = new RecordingPage();

    await page.waitForEvent('app:ready', { timeout: 500 });
    await page.waitForEvent('app:ready');

    expect(page.calls[0]).toEqual({
      mutationName: 'waitForEvent',
      args: { event: 'app:ready', timeout: 500 },
      responseType: 'WaitForEvent',
      timeout: 5500,
    });
    expect(page.calls[1]?.timeout).toBe(35000);
  });

  it('preserves an explicit zero server and transport timeout', async () => {
    const page = new RecordingPage();

    await page.waitForEvent('app:never-ready', { timeout: 0 });

    expect(page.calls[0]).toEqual({
      mutationName: 'waitForEvent',
      args: { event: 'app:never-ready', timeout: 0 },
      responseType: 'WaitForEvent',
      timeout: 0,
    });
  });
});
