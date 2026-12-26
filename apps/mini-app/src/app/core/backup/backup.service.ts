import { Injectable, inject } from '@angular/core';
import { TelegramService } from '@memo/shared/telegram';
import { VaultService } from '../privacy/vault.service';
import { VaultCipher } from '../privacy/cipher';
import { MemoRepository } from '../db/memo-repository.service';
import { BackupPayload, BackupSummary, Card } from '../models/interfaces';
import { MemoStore } from '../store/memo-store.service';

const CLOUD_META_KEY = 'backup_meta';
const CLOUD_CHUNK_PREFIX = 'backup_chunk_';
/** Telegram CloudStorage хранит до 4096 символов в значении. */
const CLOUD_CHUNK_SIZE = 4000;
const CLOUD_MAX_KEYS = 1000;

interface CloudMeta {
  readonly exportedAt: number;
  readonly deckCount: number;
  readonly cardCount: number;
  readonly chunkCount: number;
  readonly prefix?: string;
}

/**
 * Резервные копии:
 *  - файл JSON (полная копия вместе с изображениями);
 *  - Telegram CloudStorage (без изображений, зато доступна с любого устройства).
 */
@Injectable({ providedIn: 'root' })
export class BackupService {
  private readonly vault = inject(VaultService);
  private readonly repository = inject(MemoRepository);
  private readonly store = inject(MemoStore);
  private readonly telegram = inject(TelegramService);

  async createPayload(includeImages: boolean): Promise<BackupPayload> {
    const [decks, cards, images, reviewLog, settings] = await Promise.all([
      this.repository.getAllDecks(),
      this.repository.getAllCards(),
      includeImages ? this.repository.getAllImages() : Promise.resolve([]),
      this.repository.getAllReviewLog(),
      this.repository.getSettings(),
    ]);
    return {
      version: 1,
      exportedAt: Date.now(),
      orders: this.repository.orders.export(cards, decks),
      decks: includeImages
        ? decks
        : decks.map((d) => ({ ...d, cover: undefined })),
      cards: includeImages ? cards : cards.map(stripImages),
      images,
      reviewLog,
      settings,
    };
  }

  private async encode(payload: BackupPayload): Promise<string> {
    const key = this.vault.cipher;
    const data = await key.seal('backup/v2', payload);
    return JSON.stringify({ version: 2, salt: key.salt, data });
  }

  async decode(
    text: string,
    previousPassword?: string
  ): Promise<BackupPayload> {
    const raw: unknown = JSON.parse(text);
    if (!isRecord(raw) || raw['version'] !== 2) return parsePayload(raw);
    const salt = raw['salt'];
    const data = raw['data'];
    if (typeof salt !== 'string' || typeof data !== 'string')
      throw new Error('Файл повреждён');
    const key = previousPassword
      ? await VaultCipher.derive(previousPassword, salt)
      : this.vault.cipher;
    if (key.salt !== salt)
      throw new Error('Для копии нужен пароль исходного хранилища');
    try {
      return parsePayload(await key.open('backup/v2', data));
    } catch {
      throw new Error('Пароль не подходит или копия повреждена');
    }
  }

  async exportToFile(): Promise<void> {
    const payload = await this.createPayload(true);
    const ids = new Set(payload.images.map((i) => i.id));
    if (payload.cards.some((c) => c.imageId && !ids.has(c.imageId))) {
      throw new Error(
        'Не все изображения загружены. Проверьте сеть и повторите экспорт'
      );
    }
    const blob = new Blob([await this.encode(payload)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `memo-backup-${formatFileDate(payload.exportedAt)}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async importFromFile(
    file: File,
    previousPassword?: string
  ): Promise<BackupSummary> {
    const text = await file.text();
    const payload = await this.decode(text, previousPassword);
    await this.repository.replaceAll(payload);
    await this.store.reload();
    return summarize(payload);
  }

  isCloudAvailable(): boolean {
    return (
      this.telegram.isCloudStorageAvailable() || !this.telegram.isAvailable()
    );
  }

  async saveToCloud(): Promise<BackupSummary> {
    const payload = await this.createPayload(false);
    const json = await this.encode(payload);
    const chunks = splitChunks(json, CLOUD_CHUNK_SIZE);
    if (chunks.length > CLOUD_MAX_KEYS) {
      throw new Error(
        'Слишком много данных для облака Telegram. Используйте экспорт в файл.'
      );
    }
    const prefix =
      CLOUD_CHUNK_PREFIX + crypto.randomUUID().replace(/-/g, '') + '_';
    const stale = (await this.telegram.cloudGetKeys()).filter((k) =>
      k.startsWith(CLOUD_CHUNK_PREFIX)
    );
    if (stale.length + chunks.length + 1 > CLOUD_MAX_KEYS)
      throw new Error('Недостаточно места. Сохраните копию в файл');
    const meta: CloudMeta = {
      prefix,
      exportedAt: payload.exportedAt,
      deckCount: payload.decks.length,
      cardCount: payload.cards.length,
      chunkCount: chunks.length,
    };

    await Promise.all(
      chunks.map((chunk, index) =>
        this.telegram.cloudSetItem(`${prefix}${index}`, chunk)
      )
    );
    const keys = chunks.map((_, i) => prefix + i);
    const check = await this.telegram.cloudGetItems(keys);
    if (!keys.every((k, i) => check[k] === chunks[i]))
      throw new Error('Ошибка проверки копии');
    await this.telegram.cloudSetItem(CLOUD_META_KEY, JSON.stringify(meta));
    if (stale.length) await this.telegram.cloudRemoveItems(stale);
    return summarize(payload);
  }

  async getCloudSummary(): Promise<BackupSummary | null> {
    const items = await this.telegram.cloudGetItems([CLOUD_META_KEY]);
    const raw = items[CLOUD_META_KEY];
    if (!raw) {
      return null;
    }
    const meta = JSON.parse(raw) as CloudMeta;
    return {
      exportedAt: meta.exportedAt,
      deckCount: meta.deckCount,
      cardCount: meta.cardCount,
    };
  }

  async restoreFromCloud(): Promise<BackupSummary> {
    const metaItems = await this.telegram.cloudGetItems([CLOUD_META_KEY]);
    const rawMeta = metaItems[CLOUD_META_KEY];
    if (!rawMeta) {
      throw new Error('В облаке Telegram нет резервной копии');
    }
    const meta = JSON.parse(rawMeta) as CloudMeta;
    const keys = Array.from(
      { length: meta.chunkCount },
      (_, index) => `${meta.prefix ?? CLOUD_CHUNK_PREFIX}${index}`
    );
    const items = await this.telegram.cloudGetItems(keys);
    const json = keys.map((key) => items[key] ?? '').join('');
    const payload = await this.decode(json);
    await this.repository.replaceAll(payload);
    await this.store.reload();
    return summarize(payload);
  }
}

function stripImages(card: Card): Card {
  return { ...card, imageId: null, thumbnailDataUrl: null };
}

function splitChunks(text: string, size: number): readonly string[] {
  const count = Math.ceil(text.length / size);
  return Array.from({ length: count }, (_, index) =>
    text.slice(index * size, (index + 1) * size)
  );
}

function summarize(payload: BackupPayload): BackupSummary {
  return {
    exportedAt: payload.exportedAt,
    deckCount: payload.decks.length,
    cardCount: payload.cards.length,
  };
}

function parsePayload(raw: unknown): BackupPayload {
  if (!isRecord(raw) || raw['version'] !== 1) {
    throw new Error('Неподдерживаемый формат резервной копии');
  }
  if (
    !Array.isArray(raw['decks']) ||
    !Array.isArray(raw['cards']) ||
    !Array.isArray(raw['images']) ||
    !Array.isArray(raw['reviewLog']) ||
    !isRecord(raw['settings'])
  ) {
    throw new Error('Повреждённая резервная копия');
  }
  const orders = raw['orders'];
  if (
    orders !== undefined &&
    (!isRecord(orders) ||
      Array.isArray(orders) ||
      Object.values(orders).some(
        (ids) => !Array.isArray(ids) || ids.some((id) => typeof id !== 'string')
      ))
  )
    throw new Error('Повреждён порядок карточек');
  return raw as unknown as BackupPayload;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function formatFileDate(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}
