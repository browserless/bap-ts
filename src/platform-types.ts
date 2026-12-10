// Shared, runtime-free platform contract. Both platform.node.ts and
// platform.browser.ts implement this identical surface; the `#platform`
// subpath import (see package.json `imports`) selects which one is loaded —
// Node uses `ws`, bundlers targeting browsers use the native `WebSocket`.

/** WHATWG `WebSocket` subset used by the transport. Both `ws` and the native
 * browser `WebSocket` satisfy this. */
export interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(
    type: string,
    listener: (event: any) => void,
    options?: { once?: boolean },
  ): void;
  removeEventListener(type: string, listener: (event: any) => void): void;
}

/** `WebSocket.OPEN` — always `1` per the WHATWG spec. */
export const OPEN = 1;

/** Options both platform bindings accept when opening a socket. Each is
 * best-effort: the browser binding silently drops the ones the platform
 * forbids, so callers must not rely on either being enforced. */
export interface CreateWebSocketOptions {
  /**
   * Milliseconds to wait for the opening handshake before failing the dial.
   * Honored in Node (`ws`); ignored in the browser, whose `WebSocket` exposes
   * no such knob — {@link Transport} races the connect there instead.
   */
  handshakeTimeout?: number;
}

/** Factory contract for `createWebSocket`, shared by both platform bindings.
 * `protocols` selects a WebSocket subprotocol — the client always requests
 * `graphql-transport-ws`, the single protocol carrying every BrowserQL op. */
export type CreateWebSocket = (
  url: string,
  headers?: Record<string, string>,
  protocols?: string | string[],
  options?: CreateWebSocketOptions,
) => SocketLike;
