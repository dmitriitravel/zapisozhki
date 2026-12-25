import { Card, Deck, StoredImage, OutboxRecord } from '../models/interfaces';

export interface VaultHeader {
  salt: string;
  check: string;
}
const CODEC = 'memo1.';
const utf8 = new TextEncoder();
function encode(data: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < data.length; i += 16384) {
    binary += String.fromCharCode(...data.subarray(i, i + 16384));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function decode(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
}
export function freshSalt(): string {
  return encode(crypto.getRandomValues(new Uint8Array(16)));
}

/** Version 1 fixes the KDF parameters. Only the public salt and encrypted check are persisted. */
export class VaultCipher {
  private constructor(private readonly key: CryptoKey, readonly salt: string) {}

  static async derive(password: string, salt: string): Promise<VaultCipher> {
    if (!/^[\w-]{22}$/.test(salt) || encode(decode(salt)) !== salt)
      throw new Error('Повреждена соль ключа');
    const material = await crypto.subtle.importKey('raw', utf8.encode(password), 'PBKDF2', false, [
      'deriveKey',
    ]);
    const key = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: decode(salt), iterations: 600000, hash: 'SHA-256' },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
    return new VaultCipher(key, salt);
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
    if (parts.length !== 3 || !value.startsWith(CODEC) || parts[1].length !== 16) {
      throw new Error('Неизвестный формат защищённых данных');
    }
    const bytes = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: decode(parts[1]), additionalData: utf8.encode(CODEC + context) },
      this.key,
      decode(parts[2])
    );
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  }

  async header(owner: string): Promise<VaultHeader> {
    return { salt: this.salt, check: await this.seal('owner', owner) };
  }

  async verify(owner: string, header: VaultHeader): Promise<void> {
    if (header.salt !== this.salt || (await this.open<string>('owner', header.check)) !== owner) {
      throw new Error('Неверный владелец');
    }
  }

  async sealDeck<T extends Deck>(d: T): Promise<T> {
    const title = await this.seal('deck/' + d.id, [d.title, d.description, d.emoji, d.libraryId]);
    return { ...d, title, description: '', emoji: '', libraryId: null };
  }

  async readDeck(d: Deck): Promise<Deck> {
    const [title, description, emoji, libraryId] = await this.open<
      [string, string, string, string | null]
    >('deck/' + d.id, d.title);
    return { ...d, title, description, emoji, libraryId };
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
    const [question, answer, thumbnailDataUrl, deckId, imageId] = await this.open<
      [string, string, string | null, string, string | null]
    >('card/' + c.id, c.question);
    if (c.deckId !== deckId || (c.imageId ?? null) !== imageId)
      throw new Error('Карточка повреждена');
    return { ...c, question, answer, thumbnailDataUrl };
  }

  async sealImage(image: StoredImage): Promise<StoredImage> {
    return { ...image, dataUrl: await this.seal('image/' + image.id, image.dataUrl) };
  }

  async readImage(image: StoredImage): Promise<StoredImage> {
    return { ...image, dataUrl: await this.open<string>('image/' + image.id, image.dataUrl) };
  }

  async sealQueued(record: OutboxRecord): Promise<OutboxRecord> {
    const entry = record.entry;
    if (entry.kind === 'upsert-deck')
      return { ...record, entry: { ...entry, deck: await this.sealDeck(entry.deck) } };
    if (entry.kind === 'upsert-cards')
      return {
        ...record,
        entry: { ...entry, cards: await Promise.all(entry.cards.map((c) => this.sealCard(c))) },
      };
    return record;
  }
}
