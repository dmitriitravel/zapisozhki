import { setupZoneTestEnv } from 'jest-preset-angular/setup-env/zone';

import { TextDecoder, TextEncoder } from 'node:util';
import { MessageChannel, receiveMessageOnPort } from 'node:worker_threads';

// В окружении jsdom нет части Web API, которые есть и в браузере, и в Node:
// TextEncoder нужен для data URL, structuredClone — для fake-indexeddb.
Object.assign(globalThis, {
  TextEncoder: globalThis.TextEncoder ?? TextEncoder,
  TextDecoder: globalThis.TextDecoder ?? TextDecoder,
  structuredClone:
    globalThis.structuredClone ??
    (<T>(value: T): T => {
      // Match IndexedDB structured cloning for non-exportable CryptoKey objects.
      const { port1, port2 } = new MessageChannel();
      try {
        port1.postMessage(value);
        return receiveMessageOnPort(port2)?.message as T;
      } finally {
        port1.close();
        port2.close();
      }
    }),
});

import { webcrypto } from 'node:crypto';
Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });

setupZoneTestEnv({ errorOnUnknownElements: true, errorOnUnknownProperties: true });
