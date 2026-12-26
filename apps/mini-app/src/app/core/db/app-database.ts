import { VaultCipher, VaultHeader } from '../privacy/cipher';
import { META_CLOUD_USER_ID, META_LAST_PULL_AT } from '../cloud/interfaces';
import { Injectable } from '@angular/core';
import { DBSchema, IDBPDatabase, openDB } from 'idb';
import {
  Card,
  Deck,
  MetaRecord,
  OutboxRecord,
  ReviewLogEntry,
  SettingsRecord,
  StoredImage,
} from '../models/interfaces';

export const DB_NAME = 'memo-cards';
/** v2: добавлены outbox (очередь на отправку в облако) и meta (состояние синхронизации). */
// Older clients must not reopen an encrypted database and write plaintext.
export const DB_VERSION = 4;

export interface MemoDbSchema extends DBSchema {
  orders: { key: string; value: import('../manual/order').StoredOrder };
  decks: {
    key: string;
    value: Deck;
  };
  cards: {
    key: string;
    value: Card;
    indexes: { 'by-deck': string; 'by-due': number };
  };
  images: {
    key: string;
    value: StoredImage;
  };
  reviewLog: {
    key: string;
    value: ReviewLogEntry;
    indexes: { 'by-reviewed-at': number; 'by-card': string };
  };
  settings: {
    key: string;
    value: SettingsRecord;
  };
  outbox: {
    key: number;
    value: OutboxRecord;
  };
  meta: {
    key: string;
    value: MetaRecord;
  };
}

export type MemoDb = IDBPDatabase<MemoDbSchema>;

@Injectable({ providedIn: 'root' })
export class AppDatabase {
  private dbPromise: Promise<MemoDb> | null = null;

  private selected = '';
  private active: VaultCipher | null = null;
  get cipher(): VaultCipher | null {
    return this.active;
  }

  // Never load an account from an unverified Telegram id. The old database stays
  // reserved for its previously linked owner, without copying or clearing other accounts.
  async select(owner: string): Promise<VaultHeader | null> {
    if (this.selected && this.selected !== owner)
      throw new Error('Откройте приложение заново');
    this.selected = owner;
    if (!this.dbPromise) {
      const legacy = await this.open(DB_NAME);
      const known = (await legacy.get('meta', META_CLOUD_USER_ID))?.value;
      if (known === owner && owner !== 'guest') {
        this.dbPromise = Promise.resolve(legacy);
      } else {
        legacy.close();
        this.dbPromise = this.open(DB_NAME + ':account:' + owner);
      }
    }
    const db = await this.dbPromise;
    const stored = (await db.get('meta', META_CLOUD_USER_ID))?.value;
    if (stored && stored !== owner) throw new Error('Владелец базы изменился');
    const value = (await db.get('meta', 'vault:v1'))?.value;
    return typeof value === 'string'
      ? (JSON.parse(value) as VaultHeader)
      : null;
  }

  async unlock(
    owner: string,
    cipher: VaultCipher,
    header: VaultHeader
  ): Promise<void> {
    if (owner !== this.selected || !this.dbPromise)
      throw new Error('Не выбран аккаунт');
    await cipher.verify(owner, header);
    const db = await this.dbPromise;
    const existing = (await db.get('meta', 'vault:v1'))?.value;
    if (typeof existing === 'string') {
      await cipher.verify(owner, JSON.parse(existing) as VaultHeader);
      this.active = cipher;
      return;
    }
    // Encrypt outside IDB transactions. Recheck the snapshot under a write lock
    // so a second tab cannot have its changes overwritten during conversion.
    const stores = ['decks', 'cards', 'images', 'outbox', 'meta'] as const;
    const read = db.transaction([...stores], 'readonly');
    const [decks, cards, images, outbox, meta] = await Promise.all([
      read.objectStore('decks').getAll(),
      read.objectStore('cards').getAll(),
      read.objectStore('images').getAll(),
      read.objectStore('outbox').getAll(),
      read.objectStore('meta').getAll(),
    ]);
    const [ds, cs, imgs, queue] = await Promise.all([
      Promise.all(decks.map((d) => cipher.sealDeck(d))),
      Promise.all(cards.map((c) => cipher.sealCard(c))),
      Promise.all(images.map((i) => cipher.sealImage(i))),
      Promise.all(outbox.map((q) => cipher.sealQueued(q))),
    ]);
    const write = db.transaction([...stores], 'readwrite');
    const current = await Promise.all(
      stores.map((store) => write.objectStore(store).getAll())
    );
    if (
      JSON.stringify(current) !==
        JSON.stringify([decks, cards, images, outbox, meta]) ||
      meta.some(
        (m) =>
          m.key === 'vault:v1' ||
          (m.key === META_CLOUD_USER_ID && m.value !== owner)
      )
    ) {
      await write.done;
      throw new Error('Закройте другие окна и повторите вход');
    }
    await Promise.all([
      ...ds.map((d) => write.objectStore('decks').put(d)),
      ...cs.map((c) => write.objectStore('cards').put(c)),
      ...imgs.map((i) => write.objectStore('images').put(i)),
      ...queue.map((q) => write.objectStore('outbox').put(q)),
      write
        .objectStore('meta')
        .put({ key: 'vault:v1', value: JSON.stringify(header) }),
      write.objectStore('meta').put({ key: META_CLOUD_USER_ID, value: owner }),
      write.objectStore('meta').delete(META_LAST_PULL_AT),
    ]);
    await write.done;
    this.active = cipher;
  }

  getDb(): Promise<MemoDb> {
    if (!this.active || !this.dbPromise) throw new Error('База заблокирована');
    return this.dbPromise;
  }

  private open(name: string): Promise<MemoDb> {
    let blocked = false;
    return new Promise<MemoDb>((resolve, reject) => {
      openDB<MemoDbSchema>(name, DB_VERSION, {
        blocked: () => {
          blocked = true;
          reject(new Error('Закройте остальные окна приложения'));
        },
        upgrade: (db, oldVersion) => {
          if (oldVersion < 4)
            db.createObjectStore('orders', { keyPath: 'scope' });
          if (oldVersion < 1) {
            db.createObjectStore('decks', { keyPath: 'id' });

            const cards = db.createObjectStore('cards', { keyPath: 'id' });
            cards.createIndex('by-deck', 'deckId');
            cards.createIndex('by-due', 'scheduling.dueAt');

            db.createObjectStore('images', { keyPath: 'id' });

            const reviewLog = db.createObjectStore('reviewLog', {
              keyPath: 'id',
            });
            reviewLog.createIndex('by-reviewed-at', 'reviewedAt');
            reviewLog.createIndex('by-card', 'cardId');

            db.createObjectStore('settings', { keyPath: 'key' });
          }
          if (oldVersion < 2) {
            db.createObjectStore('outbox', {
              keyPath: 'seq',
              autoIncrement: true,
            });
            db.createObjectStore('meta', { keyPath: 'key' });
          }
        },
      }).then((db) => {
        if (blocked) db.close();
        else {
          db.onversionchange = () => db.close();
          resolve(db);
        }
      }, reject);
    });
  }
}
