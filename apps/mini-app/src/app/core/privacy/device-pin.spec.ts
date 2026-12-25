import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { openDB } from 'idb';
import { DevicePin, PIN_STORAGE, PinAttemptError, validPin } from './device-pin';
import { VaultCipher, freshSalt, VaultHeader } from './cipher';

describe('Device PIN', () => {
  const password = 'fixture-long-original-password';
  const pin = '038572';
  let key: VaultCipher;
  let header: VaultHeader;
  let alice: DevicePin;
  beforeAll(async () => {
    key = await VaultCipher.derive(password, freshSalt());
    header = await key.header('alice');
  });
  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory();
    alice = new DevicePin('alice', header);
  });

  it('accepts exactly six ASCII digits including leading zero', () => {
    expect(validPin(pin)).toBe(true);
    for (const bad of ['', '123', '1234567', 'abcdef', '0123 5', '12345a']) {
      expect(validPin(bad)).toBe(false);
    }
  });

  it('reopens existing encrypted cards and backup on a fresh launch, only for the same account', async () => {
    const card = await key.seal('card/c', 'private test content');
    const backup = await key.seal('backup/v2', { version: 1 });
    await expect(alice.save('incorrect password', pin)).rejects.toThrow();
    expect(await alice.enabled()).toBe(false);
    await alice.save(password, pin);
    const relaunched = new DevicePin('alice', header);
    const unlocked = await relaunched.unlock(pin);
    expect(await unlocked.open('card/c', card)).toEqual('private test content');
    expect(await unlocked.open('backup/v2', backup)).toEqual({ version: 1 });
    expect(await new DevicePin('bob', header).enabled()).toBe(false);
    expect(await new DevicePin('alice', { ...header, salt: freshSalt() }).enabled()).toBe(false);
    const db = await openDB(PIN_STORAGE);
    const [data] = await db.getAll('pins');
    expect(data.box.deviceKey.extractable).toBe(false);
    expect(JSON.stringify(data)).not.toContain(password);
    expect(JSON.stringify(data)).not.toContain(pin);
    db.close();
  }, 15000);

  it('keeps a failure count across launches and allows the password after five failures', async () => {
    await alice.save(password, pin);
    for (let remaining = 4; remaining >= 0; remaining--) {
      await expect(new DevicePin('alice', header).unlock('749286')).rejects.toMatchObject({
        remaining,
      });
    }
    expect(await alice.enabled()).toBe(false);
    await expect(alice.unlock(pin)).rejects.toBeInstanceOf(PinAttemptError);
    const db = await openDB(PIN_STORAGE);
    expect((await db.getAll('pins'))[0].box).toBeNull();
    db.close();
    await expect(
      (await VaultCipher.derive(password, header.salt)).verify('alice', header)
    ).resolves.toBeUndefined();
  }, 15000);

  it('resets failures after success and requires a valid password for replacement and removal', async () => {
    await alice.save(password, pin);
    await expect(alice.unlock('853012')).rejects.toMatchObject({ remaining: 4 });
    await alice.unlock(pin);
    await expect(alice.unlock('853012')).rejects.toMatchObject({ remaining: 4 });
    await expect(alice.save('invalid password', '158093')).rejects.toThrow();
    await expect(alice.remove('invalid password')).rejects.toThrow();
    await alice.unlock(pin);
    await alice.save(password, '158093');
    await expect(alice.unlock(pin)).rejects.toBeInstanceOf(PinAttemptError);
    await alice.unlock('158093');
    await alice.remove(password);
    expect(await alice.enabled()).toBe(false);
  }, 20000);
});
