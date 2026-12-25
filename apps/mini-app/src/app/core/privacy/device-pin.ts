import { DBSchema, IDBPDatabase, openDB } from 'idb';
import { freshSalt, PinBox, VaultCipher, VaultHeader } from './cipher';

export const PIN_LIMIT = 5;
export const PIN_STORAGE = 'memo-device-pins-v1';

export function validPin(value: string): boolean {
  return /^\d{6}$/.test(value);
}

interface PinRecord {
  readonly revision: string;
  readonly failures: number;
  readonly box: PinBox | null;
}
interface PinDatabase extends DBSchema {
  pins: { key: string; value: PinRecord };
}

export class PinAttemptError extends Error {
  constructor(readonly remaining: number) {
    super(
      remaining > 0
        ? 'Неверный PIN-код. Осталось попыток — ' + remaining + '.'
        : 'Быстрый вход отключён. Введите пароль хранилища.'
    );
  }
}

/** Local to this browser profile, account and vault. Never included in cloud sync or exports. */
export class DevicePin {
  private connection?: Promise<IDBPDatabase<PinDatabase>>;
  private readonly id: string;

  constructor(private readonly owner: string, private readonly header: VaultHeader) {
    this.id = JSON.stringify([owner, header.salt]);
  }

  private database(): Promise<IDBPDatabase<PinDatabase>> {
    return (this.connection ??= openDB<PinDatabase>(PIN_STORAGE, 1, {
      upgrade(db) {
        db.createObjectStore('pins');
      },
    }));
  }

  async enabled(): Promise<boolean> {
    const db = await this.database();
    const record = await db.get('pins', this.id);
    return !!record?.box && record.failures < PIN_LIMIT;
  }

  async save(password: string, pin: string): Promise<void> {
    if (!validPin(pin)) throw new Error('Введите ровно 6 цифр.');
    let box: PinBox;
    try {
      box = await VaultCipher.createPinBox(this.owner, this.header, password, pin);
    } catch {
      throw new Error('Не удалось подтвердить пароль хранилища.');
    }
    try {
      const db = await this.database();
      const record = { revision: freshSalt(), box, failures: 0 };
      // Verify the clone before replacing an existing PIN. Older webviews may
      // not support persisting CryptoKey even when Web Crypto is available.
      const clone: PinBox = structuredClone(box);
      if (clone.deviceKey?.extractable !== false) throw new Error('Key storage unavailable');
      await VaultCipher.openPinBox(this.owner, this.header, clone, pin);
      const tx = db.transaction('pins', 'readwrite');
      try {
        await tx.store.put(record, this.id);
        const saved = await tx.store.get(this.id);
        if (
          !saved?.box ||
          saved.revision !== record.revision ||
          saved.box.deviceKey?.extractable !== false ||
          saved.box.sealed?.byteLength !== box.sealed.byteLength
        ) {
          tx.abort();
          throw new Error('Key storage unavailable');
        }
        await tx.done;
      } catch (error) {
        await tx.done.catch(() => undefined);
        throw error;
      }
    } catch {
      throw new Error('Устройство не сохранило ключ. Используйте пароль хранилища.');
    }
  }

  async remove(password: string): Promise<void> {
    const key = await VaultCipher.derive(password, this.header.salt);
    try {
      await key.verify(this.owner, this.header);
    } catch {
      throw new Error('Проверьте пароль хранилища.');
    }
    await (await this.database()).delete('pins', this.id);
  }

  async unlock(pin: string): Promise<VaultCipher> {
    if (!validPin(pin)) throw new Error('Введите ровно 6 цифр.');
    const db = await this.database();
    // Claim an attempt under an IndexedDB write lock before doing any crypto.
    // Closing the webview or racing two tabs cannot reset the counter.
    const tx = db.transaction('pins', 'readwrite');
    const current = await tx.store.get(this.id);
    if (!current?.box || current.failures >= PIN_LIMIT) throw new PinAttemptError(0);
    const failures = current.failures + 1;
    const revision = freshSalt();
    await tx.store.put(
      { revision, failures, box: failures >= PIN_LIMIT ? null : current.box },
      this.id
    );
    await tx.done;
    let key: VaultCipher;
    try {
      key = await VaultCipher.openPinBox(this.owner, this.header, current.box, pin);
    } catch {
      throw new PinAttemptError(PIN_LIMIT - failures);
    }
    const finish = db.transaction('pins', 'readwrite');
    if ((await finish.store.get(this.id))?.revision !== revision) {
      throw new Error('Настройки PIN изменились. Используйте пароль хранилища.');
    }
    await finish.store.put({ revision, box: current.box, failures: 0 }, this.id);
    await finish.done;
    return key;
  }
}
