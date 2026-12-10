import { Browser } from './browser.js';
import type { ConnectOptions } from './types/options.js';

/**
 * Entry point for creating BAP browser sessions backed by Browserless
 * BrowserQL.
 */
export class Browserless {
  private constructor() {}

  /**
   * Creates a Browser instance configured for the BrowserQL WebSocket endpoint.
   *
   * The returned Browser opens BrowserQL-backed pages with {@link Browser.newPage}.
   */
  static connect(options: ConnectOptions): Browser {
    return new Browser(
      options.browserWSEndpoint,
      options.token,
      options.timeout,
      options.transport,
      options.connectTimeout,
    );
  }
}
