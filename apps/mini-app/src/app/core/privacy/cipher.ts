import { Card, Deck, StoredImage, OutboxRecord } from '../models/interfaces';

export interface VaultHeader {
  salt: string;
  check: string;
}
export interface PinBox {
  readonly salt: string;
  readonly deviceKey: CryptoKey;
  readonly iv: Uint8Array<ArrayBuffer>;
  readonly localIv: Uint8Array<ArrayBuffer>;
  readonly sealed: ArrayBuffer;
}

function pinContext(owner: string, header: VaultHeader, salt: string) {
  return new TextEncoder().encode(
    JSON.stringify([
      'memo-device-pin-v1',
      owner,
      header.salt,
      header.check,
      salt,
    ])
  );
}

const CODEC = 'memo1.';
const utf8 = new TextEncoder();
function encode(data: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < data.length; i += 16384) {
    binary += String.fromCharCode(...data.subarray(i, i + 16384));
  }
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}
function decode(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(
    atob(value.replace(/-/g, '+').replace(/_/g, '/')),
    (c) => c.charCodeAt(0)
  );
}
export function freshSalt(): string {
  return encode(crypto.getRandomValues(new Uint8Array(16)));
}

/** Version 1 fixes the KDF parameters. Only the public salt and encrypted check are persisted. */
export class VaultCipher {
  private constructor(private readonly key: CryptoKey, readonly salt: string) {}

  static async derive(password: string, salt: string): Promise<VaultCipher> {
    return new VaultCipher(await this.keyFor(password, salt), salt);
  }

  private static async keyFor(
    password: string,
    salt: string,
    exportable = false,
    usage: KeyUsage[] = ['encrypt', 'decrypt']
  ): Promise<CryptoKey> {
    if (!/^[\w-]{22}$/.test(salt) || encode(decode(salt)) !== salt)
      throw new Error('Повреждена соль ключа');
    const material = await crypto.subtle.importKey(
      'raw',
      utf8.encode(password),
      'PBKDF2',
      false,
      ['deriveKey']
    );
    return crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: decode(salt),
        iterations: 600000,
        hash: 'SHA-256',
      },
      material,
      { name: 'AES-GCM', length: 256 },
      exportable,
      usage
    );
  }

  // A transient key can be wrapped only during password-confirmed enrollment.
  // The active vault key and the device key always stay non-extractable.
  static async createPinBox(
    owner: string,
    header: VaultHeader,
    password: string,
    pin: string
  ): Promise<PinBox> {
    const temporary = await this.keyFor(password, header.salt, true);
    await new VaultCipher(temporary, header.salt).verify(owner, header);
    const deviceKey = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
    const salt = freshSalt();
    const pinKey = await this.keyFor(pin, salt, false, [
      'wrapKey',
      'unwrapKey',
    ]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const localIv = crypto.getRandomValues(new Uint8Array(12));
    const additionalData = pinContext(owner, header, salt);
    const wrapped = await crypto.subtle.wrapKey('raw', temporary, pinKey, {
      name: 'AES-GCM',
      iv,
      additionalData,
    });
    const sealed = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: localIv, additionalData },
      deviceKey,
      wrapped
    );
    return { salt, deviceKey, iv, localIv, sealed };
  }

  static async openPinBox(
    owner: string,
    header: VaultHeader,
    box: PinBox,
    pin: string
  ): Promise<VaultCipher> {
    const additionalData = pinContext(owner, header, box.salt);
    const wrapped = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: box.localIv, additionalData },
      box.deviceKey,
      box.sealed
    );
    const pinKey = await this.keyFor(pin, box.salt, false, [
      'wrapKey',
      'unwrapKey',
    ]);
    const key = await crypto.subtle.unwrapKey(
      'raw',
      wrapped,
      pinKey,
      { name: 'AES-GCM', iv: box.iv, additionalData },
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
    const cipher = new VaultCipher(key, header.salt);
    await cipher.verify(owner, header);
    return cipher;
  }

  async seal(context: string, value: unknown): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: utf8.encode(CODEC + context) },
      this.key,
      utf8.encode(JSON.stringify(value))
    );
    return CODEC + encode(iv) + '.' + encode(new Uint8Array(encrypted));
  }

  async open<T>(context: string, value: string): Promise<T> {
    const parts = value.split('.');
    if (
      parts.length !== 3 ||
      !value.startsWith(CODEC) ||
      parts[1].length !== 16
    ) {
      throw new Error('Неизвестный формат защищённых данных');
    }
    const bytes = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: decode(parts[1]),
        additionalData: utf8.encode(CODEC + context),
      },
      this.key,
      decode(parts[2])
    );
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  }

  async header(owner: string): Promise<VaultHeader> {
    return { salt: this.salt, check: await this.seal('owner', owner) };
  }

  async verify(owner: string, header: VaultHeader): Promise<void> {
    if (
      header.salt !== this.salt ||
      (await this.open<string>('owner', header.check)) !== owner
    ) {
      throw new Error('Неверный владелец');
    }
  }

  async sealDeck<T extends Deck>(d: T): Promise<T> {
    const title = await this.seal('deck/' + d.id, [
      d.title,
      d.description,
      d.emoji,
      d.libraryId,
      d.cover ?? '',
      d.voice ?? '',
    ]);
    const protectedDeck = {
      ...d,
      title,
      description: '',
      emoji: '',
      libraryId: null,
    };
    delete (protectedDeck as { cover?: string }).cover;
    delete (protectedDeck as { voice?: string }).voice;
    return protectedDeck;
  }

  async readDeck(d: Deck): Promise<Deck> {
    const [title, description, emoji, libraryId, cover, voice] =
      await this.open<
        [string, string, string, string | null, string?, string?]
      >('deck/' + d.id, d.title);
    return {
      ...d,
      title,
      description,
      emoji,
      libraryId,
      ...(cover ? { cover } : {}),
      ...(voice ? { voice } : {}),
    };
  }

  async sealCard<T extends Card>(c: T): Promise<T> {
    const question = await this.seal('card/' + c.id, [
      c.question,
      c.answer,
      c.thumbnailDataUrl,
      c.deckId,
      c.imageId ?? null,
    ]);
    return { ...c, question, answer: '', thumbnailDataUrl: null };
  }

  async readCard(c: Card): Promise<Card> {
    const [question, answer, thumbnailDataUrl, deckId, imageId] =
      await this.open<[string, string, string | null, string, string | null]>(
        'card/' + c.id,
        c.question
      );
    if (c.deckId !== deckId || (c.imageId ?? null) !== imageId)
      throw new Error('Карточка повреждена');
    return { ...c, question, answer, thumbnailDataUrl };
  }

  async sealImage(image: StoredImage): Promise<StoredImage> {
    return {
      ...image,
      dataUrl: await this.seal('image/' + image.id, image.dataUrl),
    };
  }

  async readImage(image: StoredImage): Promise<StoredImage> {
    return {
      ...image,
      dataUrl: await this.open<string>('image/' + image.id, image.dataUrl),
    };
  }

  async sealQueued(record: OutboxRecord): Promise<OutboxRecord> {
    const entry = record.entry;
    if (entry.kind === 'upsert-deck')
      return {
        ...record,
        entry: { ...entry, deck: await this.sealDeck(entry.deck) },
      };
    if (entry.kind === 'upsert-cards')
      return {
        ...record,
        entry: {
          ...entry,
          cards: await Promise.all(entry.cards.map((c) => this.sealCard(c))),
        },
      };
    return record;
  }
}
