import { mkdtemp, rm, writeFile, readdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { FileProtocolStorage } from 'agentarts-sdk/sdk/runtime';

const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'storage-recovery-'));
  roots.push(root);
  return root;
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

it('reopens and removes a session at the protocol node limit', async () => {
  const root = await fixture();
  const messages = Array.from({ length: 16666 }, () => ({ role: 'user', content: 'hello' }));
  const original = new FileProtocolStorage(root);
  await original.update('threads', 'session', () => ({ messages }));
  await expect(
    original.update('threads', 'larger', () => ({ messages, extra: true })),
  ).rejects.toMatchObject({ code: 'INPUT_LIMIT' });

  const reopened = new FileProtocolStorage(root);
  const session = await reopened.get<{ messages: typeof messages }>('threads', 'session');
  expect(session?.messages).toHaveLength(messages.length);
  expect(await reopened.remove('threads', 'session')).toBe(true);
});

it('scans an encrypted checkpoint at the protocol depth limit', async () => {
  const root = await fixture();
  const store = new FileProtocolStorage(root, { encryptionKey: new Uint8Array(32).fill(7) });
  let checkpoint: unknown = 'done';
  for (let level = 0; level < 64; level++) checkpoint = { next: checkpoint };
  await store.update('runs', 'checkpoint', () => checkpoint);
  await expect(store.update('runs', 'deeper', () => ({ next: checkpoint }))).rejects.toMatchObject({
    code: 'INPUT_LIMIT',
  });
  expect((await store.scan('runs')).records).toEqual([{ key: 'checkpoint', value: checkpoint }]);
});

it('allows repeated callback deletion above capacity and resumes writes only below the limit', async () => {
  const root = await fixture();
  const original = new FileProtocolStorage(root);
  for (const key of ['a', 'b', 'c']) await original.update('s', key, () => 1);
  const store = new FileProtocolStorage(root, { maxRecords: 1 });
  await expect(store.list('s')).rejects.toMatchObject({ code: 'CAPACITY' });
  await store.update('s', 'a', () => undefined);
  await store.update('s', 'b', () => undefined);
  await expect(store.update('s', 'new', () => 2)).rejects.toMatchObject({ code: 'CAPACITY' });
  await store.update('s', 'c', () => undefined);
  await store.update('s', 'new', () => 2);
  expect(await store.list('s')).toEqual([{ key: 'new', value: 2 }]);
});

it('enumerates unknown keys across empty scope pages and deletes without offset skips', async () => {
  const root = await fixture();
  const original = new FileProtocolStorage(root);
  for (let i = 0; i < 12; i++) await original.update(i % 2 ? 'other' : 's', `k${i}`, () => ({ i }));
  const store = new FileProtocolStorage(root, { maxRecords: 1 });
  let after: string | undefined;
  const seen: string[] = [];
  do {
    const page = await store.scan<{ i: number }>('s', { after, limit: 1 });
    expect(page.records.length).toBeLessThanOrEqual(1);
    for (const record of page.records) {
      seen.push(record.key);
      expect(record.value.i % 2).toBe(0);
      expect(await store.remove('s', record.key)).toBe(true);
    }
    after = page.nextCursor;
  } while (after);
  expect(seen.sort()).toEqual(['k0', 'k10', 'k2', 'k4', 'k6', 'k8']);
  expect((await original.list('other')).length).toBe(6);
  expect(await store.remove('s', 'absent')).toBe(false);
});

it.each([false, true])('recovers reduced record and total byte limits (encrypted=%s)', async encrypted => {
  const root = await fixture();
  const encryptionKey = encrypted ? new Uint8Array(32).fill(7) : undefined;
  const original = new FileProtocolStorage(root, { encryptionKey });
  await original.update('s', 'large', () => 'x'.repeat(12000));
  const store = new FileProtocolStorage(root, { encryptionKey, maxRecordBytes: 16, maxTotalBytes: 256 });
  await expect(store.update('s', 'large', () => undefined)).rejects.toThrow();
  await expect(store.scan('s', { maxRecordBytes: 16 })).rejects.toThrow();
  const page = await store.scan<string>('s', { maxRecordBytes: 16000, maxBytes: 40000 });
  expect(page.records[0]?.value.length).toBe(12000);
  await expect(store.update('s', 'new', () => 'x'.repeat(17))).rejects.toThrow();
  await store.remove('s', page.records[0]!.key, { maxRecordBytes: 16000 });
  await store.update('s', 'new', () => 'ok');
  expect(await store.get('s', 'new')).toBe('ok');
});

it('bounds directory scanning and bytes without silently completing a partial page', async () => {
  const root = await fixture();
  const store = new FileProtocolStorage(root);
  for (const key of ['a', 'b', 'c']) await store.update('s', key, () => 'x'.repeat(100));
  await expect(store.scan('s', { maxScanEntries: 2 })).rejects.toMatchObject({ code: 'INPUT_LIMIT' });
  await expect(store.scan('s', { maxBytes: 1 })).rejects.toMatchObject({ code: 'INPUT_LIMIT' });
  const keys: string[] = [];
  let after: string | undefined;
  do {
    const page = await store.scan('s', { after, maxBytes: 200 });
    expect(page.records).toHaveLength(1);
    keys.push(page.records[0]!.key);
    after = page.nextCursor;
  } while (after);
  expect(keys.sort()).toEqual(['a', 'b', 'c']);
  for (const options of [{ limit: 0 }, { maxBytes: -1 }, { maxScanEntries: NaN }, { maxRecordBytes: Infinity }, { after: '../escape' }]) {
    await expect(store.scan('s', options)).rejects.toThrow();
  }
});

it('preserves ciphertext and records on wrong-key or corrupt maintenance operations', async () => {
  const root = await fixture();
  const store = new FileProtocolStorage(root, { encryptionKey: new Uint8Array(32).fill(7) });
  await store.update('s', 'a', () => 'secret');
  const wrong = new FileProtocolStorage(root, { encryptionKey: new Uint8Array(32).fill(8) });
  await expect(wrong.remove('s', 'a')).rejects.toThrow();
  await expect(wrong.scan('s')).rejects.toThrow();
  expect(await store.get('s', 'a')).toBe('secret');
  const directory = join(root, 'agentarts-protocol-state');
  const [file] = await readdir(directory);
  await writeFile(join(directory, file!), '{}');
  await expect(store.remove('s', 'a')).rejects.toThrow();
  expect(await readdir(directory)).toEqual([file]);
});

it('serializes recovery and competing writes across instances without overbooking', async () => {
  const root = await fixture();
  const original = new FileProtocolStorage(root);
  await original.update('s', 'a', () => 1);
  await original.update('s', 'b', () => 2);
  const stores = [new FileProtocolStorage(root, { maxRecords: 1 }), new FileProtocolStorage(root, { maxRecords: 1 })];
  await Promise.all([stores[0]!.remove('s', 'a'), stores[1]!.update('s', 'b', () => undefined)]);
  const results = await Promise.allSettled(stores.map((store, i) => store.update('s', `new${i}`, () => i)));
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  expect(await stores[0]!.list('s')).toHaveLength(1);
});

it('does not follow record symlinks during maintenance', async context => {
  const root = await fixture();
  const store = new FileProtocolStorage(root);
  await store.update('s', 'a', () => 1);
  const directory = join(root, 'agentarts-protocol-state');
  const [file] = await readdir(directory);
  const target = join(root, 'outside.json');
  await writeFile(target, '{}');
  await rm(join(directory, file!));
  try {
    await symlink(target, join(directory, file!));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
      context.skip('Windows account lacks permission to create file symlinks');
      return;
    }
    throw error;
  }
  await expect(store.remove('s', 'a')).rejects.toThrow();
  await expect(store.scan('s')).rejects.toThrow();
  expect(await readdir(directory)).toEqual([file]);
});

it('allows callback deletion above total bytes while preserving write byte limits', async () => {
  const root = await fixture();
  const original = new FileProtocolStorage(root);
  await original.update('s', 'old', () => 'x'.repeat(1000));
  const store = new FileProtocolStorage(root, { maxTotalBytes: 100 });
  await expect(store.update('s', 'new', () => 'ok')).rejects.toMatchObject({ code: 'CAPACITY' });
  await store.update('s', 'old', () => undefined);
  await store.update('s', 'new', () => 'ok');
  await expect(store.update('s', 'new', () => 'x'.repeat(100))).rejects.toMatchObject({ code: 'CAPACITY' });
  expect(await store.get('s', 'new')).toBe('ok');
});

it('counts unrelated directory entries against the scan budget', async () => {
  const root = await fixture();
  const store = new FileProtocolStorage(root);
  await store.update('s', 'a', () => 1);
  await writeFile(join(root, 'agentarts-protocol-state', 'unrelated'), '');
  await expect(store.scan('s', { maxScanEntries: 1 })).rejects.toMatchObject({ code: 'INPUT_LIMIT' });
  expect((await store.scan('s', { maxScanEntries: 2 })).records).toEqual([{ key: 'a', value: 1 }]);
});

it('rejects plaintext identity substitution without deleting the file', async () => {
  const root = await fixture();
  const store = new FileProtocolStorage(root);
  await store.update('s', 'a', () => 1);
  const directory = join(root, 'agentarts-protocol-state');
  const [file] = await readdir(directory);
  await writeFile(join(directory, file!), JSON.stringify({ scope: 'other', key: 'a', value: 1 }));
  await expect(store.remove('s', 'a')).rejects.toThrow('identity mismatch');
  await expect(store.scan('s')).rejects.toThrow('identity mismatch');
  expect(await readdir(directory)).toEqual([file]);
});

it.each([false, true])('enforces the exact JSON value budget independently of envelope allowance (encrypted=%s)', async encrypted => {
  const root = await fixture();
  const encryptionKey = encrypted ? new Uint8Array(32).fill(7) : undefined;
  const store = new FileProtocolStorage(root, { encryptionKey });
  // JSON string quotes add two bytes; the non-ASCII character occupies three UTF-8 bytes.
  const value = '中' + 'x'.repeat(97); // exactly 102 serialized bytes
  await store.update('s', 'a', () => value);
  for (const maxRecordBytes of [1, 101]) {
    await expect(store.scan('s', { maxRecordBytes })).rejects.toMatchObject({ code: 'INPUT_LIMIT' });
    await expect(store.remove('s', 'a', { maxRecordBytes })).rejects.toMatchObject({ code: 'INPUT_LIMIT' });
    expect(await store.get('s', 'a')).toBe(value);
  }
  expect((await store.scan('s', { maxRecordBytes: 102 })).records).toEqual([{ key: 'a', value }]);
  expect(await store.remove('s', 'a', { maxRecordBytes: 102 })).toBe(true);
});

it('enforces reduced ordinary read budgets while allowing explicit maintenance recovery', async () => {
  const root = await fixture();
  const original = new FileProtocolStorage(root);
  await original.update('s', 'a', () => 'x'.repeat(100));
  const limited = new FileProtocolStorage(root, { maxRecordBytes: 1 });
  await expect(limited.get('s', 'a')).rejects.toMatchObject({ code: 'INPUT_LIMIT' });
  await expect(limited.update('s', 'a', () => undefined)).rejects.toMatchObject({ code: 'INPUT_LIMIT' });
  expect(await limited.remove('s', 'a', { maxRecordBytes: 102 })).toBe(true);
});
