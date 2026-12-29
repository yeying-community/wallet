import assert from 'node:assert/strict';
import test from 'node:test';
import {
  needsManualSync, readCustodyBase, readCustodySnapshot, removeCustodyBase, saveCustodyBase, sameRecoveryData
} from '../js/background/custody-snapshot.js';
import { encryptObject } from '../js/common/crypto/index.js';

const endpoint = 'https://custody.example';
const account = { id: 'a', walletId: 'local', address: 'address', index: 0, encryptedPrivateKey: 'fixture-1' };
const record = { walletId: 'original', updatedAt: '2026-09-12T00:00:00.000Z', address: account.address };
let data;
let readFailure;
globalThis.chrome = {
  storage: {
    local: {
      async get(keys) {
        if (readFailure) throw readFailure;
        return Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(key => [key, structuredClone(data[key])]));
      },
      async set(values) { Object.assign(data, structuredClone(values)); }
    }
  }
};

test.beforeEach(() => {
  readFailure = null;
  data = {
    wallets: { local: { id: 'local', accountCount: 1 } },
    accounts: { a: { ...account } },
    current_account_id: 'a',
    wallet_identities: { wid: { encryptedKeyMaterial: 'fixture-2' } },
    selected_wallet_identity_id: 'wid'
  };
});

test('an edit during an upload is detected on the next unlock', async () => {
  const sent = await readCustodySnapshot(endpoint, account);
  data.accounts.a.name = 'Edited during upload';
  await saveCustodyBase(endpoint, 'local', record, sent.fingerprint);
  const { base, fingerprint } = await readCustodySnapshot(endpoint, account);
  assert.equal(base.digest, sent.fingerprint.digest);
  assert.notEqual(base.digest, fingerprint.digest);
  assert.equal(needsManualSync(base, fingerprint), false);
  assert.doesNotMatch(JSON.stringify(base), /fixture|Edited during upload/);
  await saveCustodyBase(endpoint, 'local', record, fingerprint);
  assert.equal((await readCustodySnapshot(endpoint, account)).base.digest, fingerprint.digest);
});

test('cloud versions are isolated by endpoint and local wallet, and a restore clears upload consent', async () => {
  const { fingerprint } = await readCustodySnapshot(endpoint, account);
  const other = 'https://other.example';
  await Promise.all([
    saveCustodyBase(endpoint, 'local', record, fingerprint),
    saveCustodyBase(other, 'local', { ...record, walletId: 'other' }, fingerprint),
    saveCustodyBase(endpoint, 'second', { ...record, walletId: 'second' }, fingerprint)
  ]);
  await saveCustodyBase(endpoint, 'local', record);
  const restored = await readCustodyBase(endpoint, 'local');
  assert.deepEqual(restored, record);
  assert.equal(needsManualSync(restored, fingerprint), true);
  await removeCustodyBase(endpoint, 'local');
  assert.equal(await readCustodyBase(endpoint, 'local'), undefined);
  assert.equal((await readCustodyBase(other, 'local')).walletId, 'other');
  assert.equal((await readCustodyBase(endpoint, 'second')).walletId, 'second');
  await assert.rejects(saveCustodyBase(endpoint, 'local', { walletId: 'old' }), /备份版本/);
});

test('adding accounts is safe, while removing accounts or identities and changing keys require confirmation', async () => {
  const before = (await readCustodySnapshot(endpoint, account)).fingerprint;
  data.accounts.b = { ...account, id: 'b', index: 1, address: 'address-2', encryptedPrivateKey: 'fixture-3' };
  data.wallets.local.accountCount++;
  const after = (await readCustodySnapshot(endpoint, account)).fingerprint;
  assert.equal(needsManualSync(before, after), false);
  assert.equal(needsManualSync(after, before), true);
  assert.equal(needsManualSync(before, { ...before, identityIds: [] }), true);
  data.accounts.a.encryptedPrivateKey = 'rewrapped';
  assert.equal(needsManualSync(after, (await readCustodySnapshot(endpoint, account)).fingerprint), true);
});

test('failed reads and incomplete account or identity maps cannot produce an upload snapshot', async () => {
  const read = () => readCustodySnapshot(endpoint, account);
  readFailure = new Error('transient');
  await assert.rejects(read(), { message: /transient/ });
  readFailure = null;
  data.wallets.local.accountCount = 2;
  await assert.rejects(read(), /资料不完整/);
  data.wallets.local.accountCount = 1;
  data.wallet_identities = {};
  await assert.rejects(read(), /资料不完整/);
  data.wallet_identities = [];
  await assert.rejects(read(), /资料不完整/);
});

test('旧版 WebDAV 索引高水位可规范化为实际账户数并安全上传', async () => {
  data.accounts.c = {
    ...account, id: 'c', index: 2, address: 'address-3', encryptedPrivateKey: 'fixture-3'
  };
  data.wallets.local.accountCount = 3;
  const snapshot = await readCustodySnapshot(endpoint, account);
  assert.deepEqual(snapshot.accounts.map(item => item.index), [0, 2]);
  assert.equal(snapshot.wallet.accountCount, 2);
  assert.equal(snapshot.fingerprint.accountIds.length, 2);
});

test('旧版 WebDAV 索引高水位可规范化为实际账户数并安全上传', async () => {
  data.accounts.c = {
    ...account, id: 'c', index: 2, address: 'address-3', encryptedPrivateKey: 'fixture-3'
  };
  data.wallets.local.accountCount = 3;
  const snapshot = await readCustodySnapshot(endpoint, account);
  assert.deepEqual(snapshot.accounts.map(item => item.index), [0, 2]);
  assert.equal(snapshot.wallet.accountCount, 2);
  assert.equal(snapshot.fingerprint.accountIds.length, 2);
});

test('custody settings distinguish legacy, restored and confirmed backups without writing to the network', async () => {
  const { handleGetCustodySettings, onCustodyUnlocked } = await import('../js/background/operations/custody.js');
  const message = async () => (await handleGetCustodySettings()).settings.lastConflict;
  data.user_settings = {
    custodyEnabled: false, custodyEndpoint: endpoint,
    custodyLastConflict: '此设备缺少云端备份版本。请先导出本机钱包留存，再从云端恢复最新备份。'
  };
  assert.match(await message(), /重新开启托管/);
  data.user_settings.custodyEnabled = true;
  assert.match(await message(), /立即同步/);
  data.user_settings = { custodyEnabled: true, custodyEndpoint: endpoint };
  assert.match(await message(), /核对已有备份/);
  assert.equal((await onCustodyUnlocked('fixture')).synchronized, false);
  await saveCustodyBase(endpoint, 'local', record);
  assert.match(await message(), /立即同步/);
  assert.equal((await onCustodyUnlocked('fixture')).synchronized, false);
  const { fingerprint } = await readCustodySnapshot(endpoint, account);
  await saveCustodyBase(endpoint, 'local', record, fingerprint);
  assert.equal(await message(), '');
  assert.equal((await onCustodyUnlocked('fixture')).synchronized, false);
});

test('matching a pre-multichain backup tolerates regenerated IDs but checks every account', async () => {
  const accounts = [0, 1].map(index => ({
    index, address: '0x' + String(index + 1).repeat(40), name: 'account ' + index,
    username: '', derivationPath: "m/44'/60'/0'/0/" + index, privateKey: 'fixture-' + index
  }));
  const local = {
    wallet: { type: 'hd', name: 'HD', id: 'local' }, mnemonic: 'fixture',
    accounts: accounts.map(item => ({
      ...item, namespace: 'eip155', chainKey: 'eip155:1', accountId: 'local-' + item.index
    })),
    selectedIdentityId: '', identities: {}
  };
  const remote = {
    type: 'hd', key: 'fixture', wallet: { name: 'HD', id: 'original' },
    accounts, identities: {}, selectedIdentityId: ''
  };
  assert.equal(await sameRecoveryData(local, remote), true);
  for (const change of [
    { name: 'renamed' }, { privateKey: 'different' }, { username: 'different' },
    { derivationPath: 'other' }, { namespace: 'tron' }, { chainKey: 'eip155:137' },
    { address: accounts[0].address }
  ]) {
    const changed = structuredClone(remote);
    Object.assign(changed.accounts[1], change);
    assert.equal(await sameRecoveryData(local, changed), false);
  }
  assert.equal(await sameRecoveryData(local, { ...remote, key: 'different' }), false);
  assert.equal(await sameRecoveryData(local, { ...remote, accounts: accounts.slice(0, 1) }), false);
});

test('matching identity counts or public profiles cannot hide different credentials or recovery keys', async () => {
  const password = 'test-password';
  const keys = { privateJwk: { d: 'fixture' }, recoveryPrivateJwk: { d: 'fixture-recovery' } };
  const identity = {
    document: { walletIdentityId: 'wid' }, credentials: ['first'],
    encryptedKeyMaterial: await encryptObject(keys, password)
  };
  const local = {
    wallet: { type: 'imported', name: 'PK' },
    accounts: [{ index: 0, namespace: 'eip155', privateKey: 'test', address: '0x' + '3'.repeat(40),
      name: 'primary', username: '', derivationPath: '' }],
    selectedIdentityId: 'wid', identities: { wid: identity }
  };
  const remote = { ...structuredClone(local), type: 'imported' };
  const copy = remote.identities.wid;
  copy.encryptedKeyMaterial = await encryptObject(keys, password);
  assert.equal(await sameRecoveryData(local, remote, password), true);
  copy.credentials = ['second'];
  assert.equal(await sameRecoveryData(local, remote, password), false);
  copy.credentials = ['first'];
  copy.encryptedKeyMaterial = await encryptObject({ ...keys, recoveryPrivateJwk: { d: 'other' } }, password);
  assert.equal(await sameRecoveryData(local, remote, password), false);
});
