import { Page } from './page.js';
import { Transport, type TransportFactory } from './transport.js';

/**
 * Manages BAP pages connected to a Browserless BrowserQL endpoint.
 */
export class Browser {
  private readonly pages: Page[] = [];

  /** @internal */
  constructor(
    private readonly baseURL?: string,
    private readonly token?: string,
    private readonly timeout: number = 30000,
    private readonly transportFactory?: TransportFactory,
    private readonly connectTimeout?: number,
  ) {
    if (!baseURL && !transportFactory) {
      throw new Error(
        'Either `browserWSEndpoint` or `transport` must be provided',
      );
    }
  }

  /**
   * Opens a new BrowserQL-backed page session.
   */
  async newPage(): Promise<Page> {
    const url =
      this.baseURL && this.token
        ? `${this.baseURL}${this.baseURL.includes('?') ? '&' : '?'}token=${this.token}`
        : this.baseURL;

    // `undefined` falls back to Transport's built-in WebSocket factory.
    const transport = new Transport(
      url,
      this.timeout,
      this.transportFactory,
      this.connectTimeout,
    );
    await transport.connect();

    const page = new Page(transport);
    this.pages.push(page);
    return page;
  }

  /**
   * Returns open pages created by this Browser instance.
   */
  getPages(): Page[] {
    return this.pages.filter((p) => !p.closed);
  }

  /**
   * Closes every open page session.
   */
  async close(): Promise<void> {
    await Promise.all(
      this.pages.filter((p) => !p.closed).map((p) => p.close()),
    );
  }
}
