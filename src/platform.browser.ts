// Browser platform binding for `#platform`. Uses the native `WebSocket` and
// decodes base64 without Node's `Buffer`. Bundlers (vite/webpack/esbuild/rollup)
// pick this file via the `browser` export condition.
import type { CreateWebSocketOptions, SocketLike } from './platform-types.js';

export { OPEN } from './platform-types.js';
export type { SocketLike } from './platform-types.js';

export function createWebSocket(
  url: string,
  // Browsers forbid setting custom headers on a WebSocket handshake, so the
  // Node-side User-Agent header is intentionally ignored here.
  _headers?: Record<string, string>,
  protocols?: string | string[],
  // The native `WebSocket` has no handshake-timeout knob, so this is ignored
  // here; Transport races the connect against the caller's timeout, which
  // covers this binding.
  _options?: CreateWebSocketOptions,
): SocketLike {
  return new WebSocket(url, protocols) as unknown as SocketLike;
}

export function decodeBase64(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function readTextFile(_path: string): Promise<string> {
  return Promise.reject(
    new Error(
      'Reading script/style content from a `path` is not supported in the browser; ' +
        'use `content` or `url` instead.',
    ),
  );
}

export function writeBinaryFile(
  _path: string,
  _data: Uint8Array,
): Promise<void> {
  return Promise.reject(
    new Error(
      'Writing a screenshot/PDF to a `path` is not supported in the browser; ' +
        'use the returned bytes instead.',
    ),
  );
}
