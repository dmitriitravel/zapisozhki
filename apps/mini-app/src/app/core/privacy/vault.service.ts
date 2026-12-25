import { Injectable, inject, signal } from '@angular/core';
import type { SupabaseClient } from '@supabase/supabase-js';
import { TelegramService } from '@memo/shared/telegram';
import { CloudAuthService } from '../cloud/cloud-auth.service';
import { SupabaseClientService } from '../cloud/supabase-client.service';
import { imageStoragePath, storedImageFromBlob } from '../cloud/cloud-images';
import { STORAGE_BUCKET, SyncPullResponse, SyncPushPayload } from '../cloud/interfaces';
import { StoredImage } from '../models/interfaces';
import { AppDatabase } from '../db/app-database';
import { VaultCipher, VaultHeader, freshSalt } from './cipher';
import { DevicePin, PinAttemptError } from './device-pin';

export class VaultActivationError extends Error {}

export const SEALED_BUCKET = 'memo-encrypted';

export function sealedPath(owner: string, salt: string, id: string): string {
  if (!/^[a-zA-Z0-9_-]{1,200}$/.test(id)) throw new Error('Некорректный идентификатор изображения');
  return owner + '/' + salt + '/' + id;
}

export async function protectBatch<T extends SyncPullResponse | SyncPushPayload>(
  key: VaultCipher,
  batch: T
) {
  return {
    ...batch,
    vaultSalt: key.salt,
    cards: await Promise.all(batch.cards.map((c) => key.sealCard(c))),
    decks: await Promise.all(batch.decks.map((d) => key.sealDeck(d))),
  };
}
export async function readBatch(
  key: VaultCipher,
  batch: SyncPullResponse
): Promise<SyncPullResponse> {
  return {
    ...batch,
    cards: await Promise.all(batch.cards.map(async (c) => ({ ...c, ...(await key.readCard(c)) }))),
    decks: await Promise.all(batch.decks.map(async (d) => ({ ...d, ...(await key.readDeck(d)) }))),
  };
}

export async function uploadSealed(
  client: SupabaseClient,
  owner: string,
  key: VaultCipher,
  image: StoredImage
): Promise<void> {
  const value = await key.seal('file/' + image.id, image);
  const { error } = await client.storage
    .from(SEALED_BUCKET)
    .upload(
      sealedPath(owner, key.salt, image.id),
      new Blob([value], { type: 'application/octet-stream' }),
      { contentType: 'application/octet-stream', upsert: true, cacheControl: '0' }
    );
  if (error) throw new Error('Не удалось отправить защищённое изображение');
}

export async function downloadSealed(
  client: SupabaseClient,
  owner: string,
  key: VaultCipher,
  id: string
): Promise<StoredImage> {
  const { data, error } = await client.storage
    .from(SEALED_BUCKET)
    .download(sealedPath(owner, key.salt, id));
  if (!data || error) throw new Error('Изображение недоступно');
  const image = await key.open<StoredImage>('file/' + id, await data.text());
  if (image.id !== id || !image.dataUrl) throw new Error('Ошибка проверки изображения');
  return image;
}

@Injectable({ providedIn: 'root' })
export class VaultService {
  private readonly database = inject(AppDatabase);
  private readonly auth = inject(CloudAuthService);
  private readonly telegram = inject(TelegramService);
  private readonly cloud = inject(SupabaseClientService);
  private devicePin: DevicePin | null = null;
  private readonly enabledState = signal(false);
  readonly pinEnabled = this.enabledState.asReadonly();
  private owner = '';
  private header: VaultHeader | null = null;

  get cipher(): VaultCipher {
    const key = this.database.cipher;
    if (!key) throw new Error('Сначала разблокируйте данные');
    return key;
  }
  get onlineAccount(): boolean {
    return this.owner !== 'guest';
  }

  async prepare(): Promise<boolean> {
    this.enabledState.set(false);
    this.devicePin = null;
    this.header = null;
    this.owner = '';
    if (!this.telegram.isAvailable() && !this.telegram.getInitData()) {
      this.owner = 'guest';
      this.header = await this.database.select(this.owner);
    } else {
      const session = await this.auth.ensureSession();
      if (!session) throw new Error('Нет подтверждённого входа');
      this.owner = session.userId;
      const local = await this.database.select(this.owner);
      const client = await this.cloud.getClient();
      const { data, error } = await client
        .from('memo_vaults')
        .select('salt,key_check')
        .eq('user_id', this.owner)
        .maybeSingle();
      if (error || (local && local.salt !== data?.salt))
        throw new Error('Не удалось проверить ключ');
      this.header = data ? { salt: data.salt, check: data.key_check } : null;
    }
    if (this.header) {
      this.devicePin = new DevicePin(this.owner, this.header);
      this.enabledState.set(await this.devicePin.enabled().catch(() => false));
    }
    return !this.header;
  }

  async unlock(password: string): Promise<void> {
    if (!this.owner) throw new Error('Нет аккаунта');
    if (!this.header && password.trim().length < 14) throw new Error('Минимум 14 символов');
    const key = await VaultCipher.derive(password, this.header?.salt ?? freshSalt());
    if (!this.header) {
      const header = await key.header(this.owner);
      await key.verify(this.owner, header);
      if (this.onlineAccount) await this.migrate(await this.cloud.getClient(), key, header);
      this.header = header;
    }
    await this.database.unlock(this.owner, key, this.header);
    this.devicePin ??= new DevicePin(this.owner, this.header);
  }

  async unlockWithPin(pin: string): Promise<void> {
    if (!this.devicePin || !this.header || !this.pinEnabled()) throw new PinAttemptError(0);
    try {
      const key = await this.devicePin.unlock(pin);
      await this.database.unlock(this.owner, key, this.header);
    } catch (error) {
      if (error instanceof PinAttemptError && error.remaining === 0) this.enabledState.set(false);
      throw error;
    }
  }

  async setPin(password: string, pin: string): Promise<void> {
    this.assertOwner(this.owner);
    if (!this.devicePin) throw new Error('Сначала откройте хранилище');
    await this.devicePin.save(password, pin);
    this.enabledState.set(true);
  }

  async disablePin(password: string): Promise<void> {
    this.assertOwner(this.owner);
    if (!this.devicePin) throw new Error('Сначала откройте хранилище');
    await this.devicePin.remove(password);
    this.enabledState.set(false);
  }

  assertOwner(userId: string): void {
    if (!this.owner || this.owner !== userId || !this.database.cipher)
      throw new Error('Сменился аккаунт. Откройте приложение заново');
  }

  private async migrate(
    client: SupabaseClient,
    key: VaultCipher,
    header: VaultHeader
  ): Promise<void> {
    const { data, error } = await client.rpc('sync_pull', { since: null });
    if (error || !data) throw new Error('Облако недоступно');
    const batch = data as SyncPullResponse;
    const payload = await protectBatch(key, batch);
    await readBatch(key, payload);
    for (const id of this.imageIds(batch)) {
      sealedPath(this.owner, key.salt, id);
      const { data: blob, error: err } = await client.storage
        .from(STORAGE_BUCKET)
        .download(imageStoragePath(this.owner, id));
      if (!blob || err || !blob.size) throw new Error('Исходное изображение недоступно');
      const image = await storedImageFromBlob(id, blob);
      await uploadSealed(client, this.owner, key, image);
      const checked = await downloadSealed(client, this.owner, key, id);
      if (image.dataUrl !== checked.dataUrl) throw new Error('Не удалось проверить копию');
    }
    const { error: failed } = await client.rpc('enable_memo_vault', {
      payload: {
        ...header,
        decks: payload.decks,
        cards: payload.cards,
      },
    });
    if (failed) throw new VaultActivationError('Не удалось подтвердить шифрование');
  }

  private imageIds(batch: SyncPullResponse): string[] {
    return Array.from(
      new Set(batch.cards.flatMap((c) => (c.imageId && !c.deletedAt ? [c.imageId] : [])))
    );
  }

  // Recheck every referenced replacement before deleting a legacy object. Retriable on the next launch.
  async finishMigration(client: SupabaseClient, batch: SyncPullResponse): Promise<void> {
    const legacy = client.storage.from(STORAGE_BUCKET);
    const { data, error } = await legacy.list(this.owner, { limit: 1000 });
    if (error || !data) throw new Error('Не удалось проверить старые изображения');
    const names = new Set(data.map((x) => x.name));
    for (const id of this.imageIds(batch)) {
      if (!names.has(id)) continue;
      const copy = await downloadSealed(client, this.owner, this.cipher, id);
      const path = imageStoragePath(this.owner, id);
      const original = await legacy.download(path);
      if (
        !original.data ||
        original.error ||
        copy.dataUrl !== (await storedImageFromBlob(id, original.data)).dataUrl
      ) {
        throw new Error('Исходная копия оставлена для проверки');
      }
      const result = await legacy.remove([path]);
      if (result.error) throw new Error('Старую копию не удалось убрать');
      names.delete(id);
    }
    if (names.size) throw new Error('Остались старые изображения без карточек');
  }
}
