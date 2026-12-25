import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { TestBed } from '@angular/core/testing';
import type { Session } from '@supabase/supabase-js';
import { createInitialSchedulingState } from '@memo/shared/spaced-repetition';
import { matchesTelegramUser } from '../cloud/cloud-auth.service';
import { AppDatabase } from '../db/app-database';
import { MemoRepository } from '../db/memo-repository.service';
import { BackupService } from '../backup/backup.service';
import { VaultCipher, freshSalt } from './cipher';
import { VaultService, protectBatch, readBatch, sealedPath } from './vault.service';
import { SyncPullResponse } from '../cloud/interfaces';

const sample: SyncPullResponse = {
  settings:null, serverTime:2, reviews:[],
  decks:[{id:'d',title:'PrivateDeck',description:'PrivateDescription',emoji:'👍',isActive:true,libraryId:null,createdAt:1,updatedAt:1,deletedAt:null}],
  cards:[{id:'c',deckId:'d',question:'PrivateQuestion',answer:'PrivateAnswer',imageId:'img',thumbnailDataUrl:'PrivateThumbnail',
    scheduling:createInitialSchedulingState(1),createdAt:1,updatedAt:1,deletedAt:null}]
};

describe('Account and content protection',()=>{
  let key:VaultCipher;
  beforeAll(async()=>{key=await VaultCipher.derive('example test passphrase',freshSalt());});
  beforeEach(()=>{globalThis.indexedDB=new IDBFactory();});
  it('requires matching verified Telegram identity',()=>{
    const session={user:{app_metadata:{telegram_id:42}}} as unknown as Session;
    expect(matchesTelegramUser(session,42)).toBe(true);
    expect(matchesTelegramUser(session,43)).toBe(false);
    expect(matchesTelegramUser(session,null)).toBe(false);
    expect(matchesTelegramUser({user:{app_metadata:{}}} as Session,42)).toBe(false);
  });
  it('round-trips cards, thumbnails and deck titles without plain content',async()=>{
    const payload=await protectBatch(key,sample);
    expect(JSON.stringify(payload)).not.toContain('Private');
    expect((await readBatch(key,payload)).cards).toEqual(sample.cards);
    expect((await readBatch(key,payload)).decks).toEqual(sample.decks);
    await expect(key.readCard({...payload.cards[0],id:'other'})).rejects.toThrow();
    await expect(key.readCard({...payload.cards[0],imageId:'other'})).rejects.toThrow();
  });
  it('binds files to their id and rejects tampering and an incorrect password',async()=>{
    const data=await key.seal('file/1','PrivateImage');
    expect(await key.open('file/1',data)).toBe('PrivateImage');
    expect(data).not.toEqual(await key.seal('file/1','PrivateImage'));
    await expect(key.open('file/2',data)).rejects.toBeDefined();
    await expect(key.open('file/1',data.slice(0,-3))).rejects.toBeDefined();
    const other=await VaultCipher.derive('other test passphrase',key.salt);
    await expect(other.open('file/1',data)).rejects.toBeDefined();
    expect(()=>sealedPath('user', key.salt, '../other')).toThrow();
  });
  it('isolates accounts, protects outbox and reopens the original data intact',async()=>{
    const db=TestBed.inject(AppDatabase);
    const repo=TestBed.inject(MemoRepository);
    expect(()=>db.getDb()).toThrow();
    await db.select('alice');
    await db.unlock('alice',key,await key.header('alice'));
    await repo.putDeck(sample.decks[0]);
    await repo.putCard(sample.cards[0]);
    await repo.putImage({id:'img',dataUrl:'PrivateImage',width:1,height:1,createdAt:1});
    const raw=await db.getDb();
    for(const name of ['cards','decks','images','outbox'] as const) {
      expect(JSON.stringify(await raw.getAll(name))).not.toContain('Private');
    }
    const bob = new AppDatabase();
    expect(await bob.select('bob')).toBeNull();
    await bob.unlock('bob',key,await key.header('bob'));
    expect(await (await bob.getDb()).count('cards')).toBe(0);
    await expect(db.select('bob')).rejects.toThrow();
    const reopened = new AppDatabase();
    const header=await reopened.select('alice');
    await reopened.unlock('alice',key,header!);
    expect(await (await reopened.getDb()).count('outbox')).toBe(3);
    expect((await repo.getImage('img'))?.dataUrl).toBe('PrivateImage');
    expect((await repo.getAllCards())[0].question).toBe('PrivateQuestion');
  });
  it('protects backups and rejects damaged copies before restore',async()=>{
    TestBed.configureTestingModule({providers:[{provide:VaultService,useValue:{cipher:key}}]});
    const service=TestBed.inject(BackupService);
    const payload={version:1,exportedAt:1,images:[],reviewLog:[],cards:sample.cards,decks:sample.decks,settings:{}};
    const data=await key.seal('backup/v2',payload);
    const envelope=JSON.stringify({version:2,data,salt:key.salt});
    expect(envelope).not.toContain('Private');
    expect(await service.decode(envelope)).toEqual(payload);
    await expect(service.decode(envelope,'incorrect test password')).rejects.toThrow();
    await expect(service.decode(JSON.stringify({version:2,data:data.slice(0,-5),salt:key.salt}))).rejects.toThrow();
  });
});
