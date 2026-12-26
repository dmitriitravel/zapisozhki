import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { TestBed } from '@angular/core/testing';
import type { Session } from '@supabase/supabase-js';
import { createInitialSchedulingState } from '@memo/shared/spaced-repetition';
import { matchesTelegramUser } from '../cloud/cloud-auth.service';
import { openDB } from 'idb';
import { TelegramService } from '@memo/shared/telegram';
import { CloudAuthService } from '../cloud/cloud-auth.service';
import { SupabaseClientService } from '../cloud/supabase-client.service';
import { SyncService } from '../cloud/sync.service';
import { META_CLOUD_USER_ID } from '../cloud/interfaces';
import { AppDatabase, DB_NAME, MemoDbSchema } from '../db/app-database';
import { MemoRepository } from '../db/memo-repository.service';
import { BackupService } from '../backup/backup.service';
import { VaultCipher, freshSalt } from './cipher';
import {
  VaultActivationError,
  VaultService,
  protectBatch,
  readBatch,
  sealedPath,
} from './vault.service';
import { SyncPullResponse } from '../cloud/interfaces';

const sample: SyncPullResponse = {
  settings: null,
  serverTime: 2,
  reviews: [],
  decks: [
    {
      id: 'd',
      title: 'PrivateDeck',
      description: 'PrivateDescription',
      cover: 'PrivateCover',
      voice: 'PrivateVoice',
      emoji: '👍',
      isActive: true,
      libraryId: null,
      createdAt: 1,
      updatedAt: 1,
      deletedAt: null,
    },
  ],
  cards: [
    {
      id: 'c',
      deckId: 'd',
      question: 'PrivateQuestion',
      answer: 'PrivateAnswer',
      imageId: 'img',
      thumbnailDataUrl: 'PrivateThumbnail',
      scheduling: createInitialSchedulingState(1),
      createdAt: 1,
      updatedAt: 1,
      deletedAt: null,
    },
  ],
};

describe('Account and content protection', () => {
  let key: VaultCipher;
  beforeAll(async () => {
    key = await VaultCipher.derive('example test passphrase', freshSalt());
  });
  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory();
  });
  it('requires matching verified Telegram identity', () => {
    const session = {
      user: { app_metadata: { telegram_id: 42 } },
    } as unknown as Session;
    expect(matchesTelegramUser(session, 42)).toBe(true);
    expect(matchesTelegramUser(session, 43)).toBe(false);
    expect(matchesTelegramUser(session, null)).toBe(false);
    expect(
      matchesTelegramUser({ user: { app_metadata: {} } } as Session, 42)
    ).toBe(false);
  });
  it('round-trips cards, thumbnails and deck titles without plain content', async () => {
    const payload = await protectBatch(key, sample);
    expect(JSON.stringify(payload)).not.toContain('Private');
    expect((await readBatch(key, payload)).cards).toEqual(sample.cards);
    expect((await readBatch(key, payload)).decks).toEqual(sample.decks);
    await expect(
      key.readCard({ ...payload.cards[0], id: 'other' })
    ).rejects.toThrow();
    await expect(
      key.readCard({ ...payload.cards[0], imageId: 'other' })
    ).rejects.toThrow();
  });
  it('binds files to their id and rejects tampering and an incorrect password', async () => {
    const data = await key.seal('file/1', 'PrivateImage');
    expect(await key.open('file/1', data)).toBe('PrivateImage');
    expect(data).not.toEqual(await key.seal('file/1', 'PrivateImage'));
    await expect(key.open('file/2', data)).rejects.toBeDefined();
    await expect(key.open('file/1', data.slice(0, -3))).rejects.toBeDefined();
    const other = await VaultCipher.derive('other test passphrase', key.salt);
    await expect(other.open('file/1', data)).rejects.toBeDefined();
    expect(() => sealedPath('user', key.salt, '../other')).toThrow();
  });
  it('isolates accounts, protects outbox and reopens the original data intact', async () => {
    const db = TestBed.inject(AppDatabase);
    const repo = TestBed.inject(MemoRepository);
    expect(() => db.getDb()).toThrow();
    await db.select('alice');
    await db.unlock('alice', key, await key.header('alice'));
    await repo.putDeck(sample.decks[0]);
    await repo.putCard(sample.cards[0]);
    await repo.putImage({
      id: 'img',
      dataUrl: 'PrivateImage',
      width: 1,
      height: 1,
      createdAt: 1,
    });
    const raw = await db.getDb();
    for (const name of ['cards', 'decks', 'images', 'outbox'] as const) {
      expect(JSON.stringify(await raw.getAll(name))).not.toContain('Private');
    }
    const bob = new AppDatabase();
    expect(await bob.select('bob')).toBeNull();
    await bob.unlock('bob', key, await key.header('bob'));
    expect(await (await bob.getDb()).count('cards')).toBe(0);
    await expect(db.select('bob')).rejects.toThrow();
    const reopened = new AppDatabase();
    const header = await reopened.select('alice');
    if (!header) throw new Error('Missing vault header');
    await reopened.unlock('alice', key, header);
    expect(await (await reopened.getDb()).count('outbox')).toBe(3);
    expect((await repo.getImage('img'))?.dataUrl).toBe('PrivateImage');
    expect((await repo.getAllCards())[0].question).toBe('PrivateQuestion');
  });
  it('protects backups and rejects damaged copies before restore', async () => {
    TestBed.configureTestingModule({
      providers: [{ provide: VaultService, useValue: { cipher: key } }],
    });
    const service = TestBed.inject(BackupService);
    const payload = {
      version: 1,
      exportedAt: 1,
      images: [],
      reviewLog: [],
      orders: { all: ['c'], 'deck/d': ['c'] },
      cards: sample.cards,
      decks: sample.decks,
      settings: {},
    };
    const data = await key.seal('backup/v2', payload);
    const envelope = JSON.stringify({ version: 2, data, salt: key.salt });
    expect(envelope).not.toContain('Private');
    expect(await service.decode(envelope)).toEqual(payload);
    await expect(
      service.decode(envelope, 'incorrect test password')
    ).rejects.toThrow();
    await expect(
      service.decode(
        JSON.stringify({ version: 2, data: data.slice(0, -5), salt: key.salt })
      )
    ).rejects.toThrow();
  });

  it('migrates a linked legacy database and preserves offline edits and images', async () => {
    await new AppDatabase().select('bob');
    const legacy = await openDB<MemoDbSchema>(DB_NAME);
    await legacy.put('meta', { key: META_CLOUD_USER_ID, value: 'alice' });
    await legacy.put('cards', sample.cards[0]);
    await legacy.put('decks', sample.decks[0]);
    const image = {
      id: 'img',
      dataUrl: 'PrivateImage',
      width: 1,
      height: 1,
      createdAt: 1,
    };
    await legacy.put('images', image);
    const pending = {
      seq: 7,
      createdAt: 1,
      entry: { kind: 'upsert-cards' as const, cards: sample.cards },
    };
    await legacy.put('outbox', pending);
    const other = new AppDatabase();
    await other.select('bob');
    await other.unlock('bob', key, await key.header('bob'));
    expect(await (await other.getDb()).count('cards')).toBe(0);
    expect(await legacy.get('images', 'img')).toEqual(image);
    const db = TestBed.inject(AppDatabase);
    expect(await db.select('alice')).toBeNull();
    const header = await key.header('alice');
    await expect(
      db.unlock('alice', key, await key.header('bob'))
    ).rejects.toThrow();
    expect(await legacy.get('outbox', 7)).toEqual(pending);
    await db.unlock('alice', key, header);
    const repo = TestBed.inject(MemoRepository);
    expect(await repo.getOutbox()).toEqual([pending]);
    expect(await repo.getImage('img')).toEqual(image);
    expect(await repo.getAllCards()).toEqual(sample.cards);
    for (const name of ['cards', 'decks', 'images', 'outbox'] as const) {
      expect(JSON.stringify(await legacy.getAll(name))).not.toContain(
        'Private'
      );
    }
    legacy.close();
  });

  it('retains unconfirmed writes and retries through the encrypted sync path', async () => {
    let saved = '';
    let verified = false;
    const query = {
      select: jest.fn().mockReturnThis(),
      eq: jest.fn().mockReturnThis(),
      maybeSingle: async () => ({
        data: verified
          ? { updated_at: 1, deleted_at: null, question: saved }
          : null,
      }),
    };
    const rpc = jest.fn(
      async (name: string, body: { payload: SyncPullResponse }) => {
        if (name === 'memo_order_pull') return { data: [] };
        if (name === 'sync_pull')
          return { data: { ...sample, cards: [], decks: [] } };
        saved = body.payload.cards[0].question;
        return { data: { serverTime: 2 } };
      }
    );
    const client = { rpc, from: () => query };
    TestBed.configureTestingModule({
      providers: [
        {
          provide: VaultService,
          useValue: {
            cipher: key,
            assertOwner: jest.fn(),
            finishMigration: async () => undefined,
          },
        },
        {
          provide: CloudAuthService,
          useValue: {
            isAvailable: () => true,
            ensureSession: async () => ({ userId: 'alice' }),
          },
        },
        {
          provide: SupabaseClientService,
          useValue: { getClient: async () => client },
        },
      ],
    });
    const db = TestBed.inject(AppDatabase);
    await db.select('alice');
    await db.unlock('alice', key, await key.header('alice'));
    const repo = TestBed.inject(MemoRepository);
    await repo.putDeck(sample.decks[0]);
    await repo.putCard({ ...sample.cards[0], imageId: null });
    const sync = TestBed.inject(SyncService);
    await sync.start();
    expect(sync.status().state).toEqual('error');
    expect(await repo.countOutbox()).toEqual(2);
    expect(saved.startsWith('memo1.')).toBe(true);
    expect(JSON.stringify(rpc.mock.calls)).not.toContain('Private');
    verified = true;
    await sync.syncNow();
    expect(sync.status().state).toEqual('idle');
    expect(await repo.countOutbox()).toEqual(0);
  });

  it('blocks cloud conversion on a failed image readback, then checks the replacement before cleanup', async () => {
    let available = false;
    let encrypted = '';
    const file = new Blob(['PrivateImage'], { type: 'image/jpeg' });
    const remove = jest.fn(async () => ({ error: null }));
    const legacy = {
      list: async () => ({ data: [{ name: 'img' }] }),
      download: async () => ({ data: file }),
      remove,
    };
    const secure = {
      upload: async (_path: string, blob: Blob) => {
        encrypted = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(reader.error);
          reader.readAsText(blob);
        });
        return { error: null };
      },
      download: async () => ({
        data: available ? { text: async () => encrypted } : null,
      }),
    };
    const query = {
      select: jest.fn().mockReturnThis(),
      eq: jest.fn().mockReturnThis(),
      maybeSingle: async () => ({ data: null }),
    };
    let denied = true;
    const rpc = jest.fn(async (name: string) => ({
      data: name === 'sync_pull' ? sample : null,
      error: name === 'enable_memo_vault' && denied ? { code: '42702' } : null,
    }));
    const client = {
      rpc,
      from: () => query,
      storage: {
        from: (bucket: string) => (bucket === 'card-images' ? legacy : secure),
      },
    };
    TestBed.configureTestingModule({
      providers: [
        {
          provide: CloudAuthService,
          useValue: { ensureSession: async () => ({ userId: 'alice' }) },
        },
        {
          provide: SupabaseClientService,
          useValue: { getClient: async () => client },
        },
        { provide: TelegramService, useValue: { isAvailable: () => true } },
      ],
    });
    const vault = TestBed.inject(VaultService);
    expect(await vault.prepare()).toBe(true);
    await expect(
      vault.unlock('example passphrase for testing')
    ).rejects.toThrow();
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(remove).not.toHaveBeenCalled();
    available = true;
    await expect(
      vault.unlock('example passphrase for testing')
    ).rejects.toThrow(VaultActivationError);
    expect(remove).not.toHaveBeenCalled();
    expect(TestBed.inject(AppDatabase).cipher).toBeNull();
    denied = false;
    await vault.unlock('example passphrase for testing');
    expect(rpc).toHaveBeenCalledWith('enable_memo_vault', expect.anything());
    expect(JSON.stringify(rpc.mock.calls)).not.toContain('Private');
    expect(encrypted.startsWith('memo1.')).toBe(true);
    expect(remove).not.toHaveBeenCalled();
    await vault.finishMigration(client as never, sample);
    expect(remove).toHaveBeenCalledWith(['alice/img']);
  });
});
