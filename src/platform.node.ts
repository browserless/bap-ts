// Node platform binding for `#platform`. Uses the `ws` package (so custom
// headers like User-Agent can be sent) and Node's filesystem for `path` reads
// and writes.
import { readFile, writeFile } from 'node:fs/promises';

import WebSocketImpl from 'ws';

import type { CreateWebSocketOptions, SocketLike } from './platform-types.js';

export { OPEN } from './platform-types.js';
export type { SocketLike } from './platform-types.js';

export function createWebSocket(
  url: string,
  headers?: Record<string, string>,
  protocols?: string | string[],
  options?: CreateWebSocketOptions,
): SocketLike {
  return new WebSocketImpl(url, protocols ?? [], {
    headers,
    // `ws` has no handshake deadline unless one is given, so a server that
    // accepts the TCP/TLS connection but stalls the upgrade — a BrowserQL
    // endpoint holding the socket while it waits for a free worker — would
    // hang the dial indefinitely.
    handshakeTimeout: options?.handshakeTimeout,
    // `ws`'s client default for permessage-deflate is deliberately left alone.
    // Browserless's BQL server does not enable it (its WebSocketServer takes
    // ws's server-side default of `false`), so the offer is simply declined and
    // nothing is compressed either way. Forcing it off here would buy nothing
    // against that server while denying compression to anyone pointing this
    // client at a deployment that does enable it — where, over a WAN, deflating
    // page HTML and base64 screenshots is likely the better trade.
  }) as unknown as SocketLike;
}

export function decodeBase64(base64: string): Uint8Array {
  return Buffer.from(base64, 'base64');
}

export function readTextFile(path: string): Promise<string> {
  return readFile(path, 'utf8');
}

export function writeBinaryFile(path: string, data: Uint8Array): Promise<void> {
  return writeFile(path, data);
}
