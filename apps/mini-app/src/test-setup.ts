import { setupZoneTestEnv } from 'jest-preset-angular/setup-env/zone';

import { TextDecoder, TextEncoder } from 'node:util';
import { deserialize, serialize } from 'node:v8';

// В окружении jsdom нет части Web API, которые есть и в браузере, и в Node:
// TextEncoder нужен для data URL, structuredClone — для fake-indexeddb.
Object.assign(globalThis, {
  TextEncoder: globalThis.TextEncoder ?? TextEncoder,
  TextDecoder: globalThis.TextDecoder ?? TextDecoder,
  structuredClone:
    globalThis.structuredClone ??
    (<T>(value: T): T => deserialize(serialize(value)) as T),
});

import { webcrypto } from 'node:crypto';
Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });

setupZoneTestEnv({ errorOnUnknownElements: true, errorOnUnknownProperties: true });
