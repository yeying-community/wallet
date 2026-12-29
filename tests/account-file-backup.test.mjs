import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.chrome = {
  storage: {
    local: {
      _data: {},
      async get(key) { return typeof key === 'string' ? { [key]: this._data[key] } : { ...this._data }; },
      async set(values) { Object.assign(this._data, values); },
      async remove(key) { delete this._data[key]; },
      async clear() { this._data = {}; }
    }
  }
};

const PASSWORD = 'Backup-Pass-123';
const LOCAL_PASSWORD = 'Device-B-Pass-456';
const LEGACY_IDENTITY_PASSWORD = 'Identity-Old-456';
// Hardhat 公开测试向量(公链尽人皆知,无真实资产)
const TEST_PRIVKEY_0 = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const { createHDWallet, importHDWallet, deriveSubAccount, deriveTronSubAccount, getWalletMnemonic, getAccountPrivateKey, importTronPrivateKeyWallet } = await import('../js/background/vault.js');
const { handleExportAccountsFile, handleImportAccountsFile, handleImportTronHDWallet } = await import('../js/background/operations/wallet.js');
const { saveWallet, saveAccount, getAccountList, getWallets, clearAllData } = await import('../js/storage/index.js');
const { createWalletIdentity } = await import('../js/common/identity/identity-document.js');
const { encryptObject, decryptObject } = await import('../js/common/crypto/index.js');
const {
  saveEncryptedIdentity,
  saveIdentityCredentials,
  getIdentity,
  decryptIdentityKeyMaterial
} = await import('../js/storage/identity-storage.js');

test('encrypted account file restores HD accounts and metadata', async () => {
  await clearAllData();
  const { wallet, mainAccount } = await createHDWallet('Primary', PASSWORD);
  mainAccount.username = 'alice';
  const second = await deriveSubAccount(wallet, 1, 'Savings', PASSWORD);
  await saveWallet({ ...wallet, accountCount: 2 });
  await saveAccount(mainAccount);
  await saveAccount(second);

  const exported = await handleExportAccountsFile(PASSWORD);
  assert.equal(exported.success, true);
  assert.equal(exported.accountCount, 2);
  assert.equal(exported.file.format, 'yeying-wallet-accounts');
  assert.ok(exported.file.ciphertext);

  const addresses = [mainAccount.address, second.address].sort();
  await clearAllData();
  const imported = await handleImportAccountsFile(exported.file, PASSWORD);
  assert.deepEqual(imported, {
    success: true,
    imported: 2,
    skipped: 0,
    importedIdentities: 0,
    skippedIdentities: 0,
    warnings: []
  });

  const restored = await getAccountList();
  assert.deepEqual(restored.map(account => account.address).sort(), addresses);
  assert.equal(restored.find(account => account.index === 0)?.username, 'alice');
  assert.equal(restored.find(account => account.index === 0)?.name, 'Primary');
  assert.equal(restored.find(account => account.index === 1)?.name, 'Savings');
});

test('encrypted account file fills missing HD sub-accounts in an existing wallet and restores its identity', async () => {
  await clearAllData();
  const source = await createHDWallet('Source primary', PASSWORD);
  const sourceSubAccount = await deriveSubAccount(source.wallet, 1, 'Existing sub-account', PASSWORD);
  const missingSubAccount = await deriveSubAccount(source.wallet, 2, 'Missing sub-account', PASSWORD);
  await saveWallet({ ...source.wallet, accountCount: 3 });
  await saveAccount(source.mainAccount);
  await saveAccount(sourceSubAccount);
  await saveAccount(missingSubAccount);

  const identity = await createWalletIdentity();
  const identityId = identity.document.walletIdentityId;
  await saveEncryptedIdentity(identityId, identity, PASSWORD);
  const identityCredentials = [{
    credential: 'header.payload.signature',
    type: ['VerifiableCredential', 'UsernameCredential']
  }];
  await saveIdentityCredentials(identityId, identityCredentials);
  const exported = await handleExportAccountsFile(PASSWORD);
  assert.equal(exported.success, true);

  const mnemonic = await getWalletMnemonic(source.wallet, PASSWORD);
  await clearAllData();
  const local = await importHDWallet('Local primary', mnemonic, LOCAL_PASSWORD);
  const localSubAccount = await deriveSubAccount(local.wallet, 1, 'Local sub-account', LOCAL_PASSWORD);
  await saveWallet({ ...local.wallet, accountCount: 2 });
  await saveAccount(local.mainAccount);
  await saveAccount(localSubAccount);

  const imported = await handleImportAccountsFile(exported.file, LOCAL_PASSWORD, { backupPassword: PASSWORD });
  assert.deepEqual(imported, {
    success: true,
    imported: 1,
    skipped: 2,
    importedIdentities: 1,
    skippedIdentities: 0,
    warnings: []
  });

  const localWallets = Object.values(await getWallets());
  assert.equal(localWallets.length, 1, '恢复应复用本地 HD 钱包记录');
  assert.equal(localWallets[0].id, local.wallet.id);
  assert.equal(localWallets[0].accountCount, 3);

  const restoredAccounts = await getAccountList();
  assert.deepEqual(restoredAccounts.map(account => account.index).sort((a, b) => a - b), [0, 1, 2]);
  assert.ok(restoredAccounts.every(account => account.walletId === local.wallet.id));
  assert.equal(restoredAccounts.find(account => account.index === 2)?.address, missingSubAccount.address);
  assert.equal(restoredAccounts.find(account => account.index === 1)?.id, localSubAccount.id, '已有子账户应保留');

  const restoredIdentity = await getIdentity(identityId);
  assert.equal(restoredIdentity.document.id, identity.document.id);
  assert.deepEqual(restoredIdentity.credentials, identityCredentials);
  const keyMaterial = await decryptIdentityKeyMaterial(restoredIdentity, LOCAL_PASSWORD);
  assert.equal(keyMaterial.privateJwk.d, identity.privateJwk.d);
  assert.equal(keyMaterial.recoveryPrivateJwk.d, identity.recoveryPrivateJwk.d);
  await assert.rejects(() => decryptIdentityKeyMaterial(restoredIdentity, PASSWORD));
  const restoredChild = restoredAccounts.find(account => account.index === 2);
  assert.equal(await getAccountPrivateKey(restoredChild, LOCAL_PASSWORD), await getAccountPrivateKey(missingSubAccount, PASSWORD));
  await assert.rejects(() => getAccountPrivateKey(restoredChild, PASSWORD));
});

test('encrypted account file round-trips a non-EVM (Tron) HD sub-account by namespace', async () => {
  await clearAllData();
  const { wallet, mainAccount } = await createHDWallet('Primary', PASSWORD);
  const tron = await deriveTronSubAccount(wallet, 1, 'My Tron', PASSWORD, { tronReference: 'mainnet' });
  await saveWallet({ ...wallet, accountCount: 2 });
  await saveAccount(mainAccount);
  await saveAccount(tron);

  // Sanity: the derived account is a Tron Base58 (T…) address in the tron namespace.
  assert.match(String(tron.address), /^T[1-9A-HJ-NP-Za-km-z]+$/);
  assert.equal(tron.namespace, 'tron');

  const exported = await handleExportAccountsFile(PASSWORD);
  assert.equal(exported.success, true);
  assert.equal(exported.file.version, 2);

  await clearAllData();
  const imported = await handleImportAccountsFile(exported.file, PASSWORD);
  assert.equal(imported.success, true);
  assert.equal(imported.imported, 2);

  const restored = await getAccountList();
  const restoredTron = restored.find(account => account.index === 1);
  assert.ok(restoredTron, 'Tron 子账户应被恢复');
  // 关键：按 namespace 重派生为 Tron（修复前会被误派生成 EVM 0x 地址）
  assert.equal(restoredTron.namespace, 'tron');
  assert.equal(restoredTron.address, tron.address);
  assert.match(String(restoredTron.address), /^T/);
});

test('encrypted account file round-trips a non-EVM (Tron) IMPORTED private-key wallet', async () => {
  await clearAllData();
  const TRON_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
  const { wallet, mainAccount } = await importTronPrivateKeyWallet('My Tron Key', TRON_PK, PASSWORD, { tronReference: 'mainnet' });
  await saveWallet(wallet);
  await saveAccount(mainAccount);
  assert.match(String(mainAccount.address), /^T[1-9A-HJ-NP-Za-km-z]+$/);
  assert.equal(mainAccount.namespace, 'tron');

  const exported = await handleExportAccountsFile(PASSWORD);
  assert.equal(exported.success, true);
  assert.equal(exported.file.version, 2);

  await clearAllData();
  const imported = await handleImportAccountsFile(exported.file, PASSWORD);
  assert.equal(imported.success, true);
  assert.equal(imported.imported, 1);

  const restored = await getAccountList();
  assert.equal(restored.length, 1);
  // 关键：IMPORTED 私钥钱包按 namespace 还原为 Tron（修复前会被当 EVM 还原成 0x 地址）
  assert.equal(restored[0].namespace, 'tron');
  assert.equal(restored[0].address, mainAccount.address);
  assert.match(String(restored[0].address), /^T/);
});

test('encrypted account file carries the identity service endpoint and restores it', async () => {
  await clearAllData();
  const { wallet, mainAccount } = await createHDWallet('Primary', PASSWORD);
  await saveWallet(wallet);
  await saveAccount(mainAccount);

  const exported = await handleExportAccountsFile(PASSWORD, 'http://localhost:8100/');
  assert.equal(exported.success, true);

  await clearAllData();
  const imported = await handleImportAccountsFile(exported.file, PASSWORD);
  assert.equal(imported.success, true);
  assert.equal(imported.identityEndpoint, 'http://localhost:8100');
});

test('legacy encrypted account file without an identity endpoint remains importable', async () => {
  await clearAllData();
  const { wallet, mainAccount } = await createHDWallet('Primary', PASSWORD);
  await saveWallet(wallet);
  await saveAccount(mainAccount);

  const exported = await handleExportAccountsFile(PASSWORD);
  assert.equal(exported.success, true);

  await clearAllData();
  const imported = await handleImportAccountsFile(exported.file, PASSWORD);
  assert.deepEqual(imported, {
    success: true,
    imported: 1,
    skipped: 0,
    importedIdentities: 0,
    skippedIdentities: 0,
    warnings: []
  });
});

test('wrong password cannot import encrypted account file', async () => {
  await clearAllData();
  const { wallet, mainAccount } = await createHDWallet('Primary', PASSWORD);
  await saveWallet(wallet);
  await saveAccount(mainAccount);
  const exported = await handleExportAccountsFile(PASSWORD);
  await clearAllData();
  const result = await handleImportAccountsFile(exported.file, 'Wrong-Pass-123');
  assert.equal(result.success, false);
});

test('encrypted account file restores Wallet Identity control material and credentials', async () => {
  await clearAllData();
  const { wallet, mainAccount } = await createHDWallet('Primary', PASSWORD);
  await saveWallet(wallet);
  await saveAccount(mainAccount);

  const identity = await createWalletIdentity();
  const identityId = identity.document.walletIdentityId;
  await saveEncryptedIdentity(identityId, identity, PASSWORD);
  await saveIdentityCredentials(identityId, [{
    credential: 'header.payload.signature',
    type: ['VerifiableCredential', 'UsernameCredential']
  }]);

  const exported = await handleExportAccountsFile(PASSWORD);
  assert.equal(exported.success, true);
  await clearAllData();

  const imported = await handleImportAccountsFile(exported.file, PASSWORD);
  assert.equal(imported.success, true);

  const restored = await getIdentity(identityId);
  assert.equal(restored.document.id, identity.document.id);
  assert.deepEqual(restored.credentials, [{
    credential: 'header.payload.signature',
    type: ['VerifiableCredential', 'UsernameCredential']
  }]);
  const material = await decryptIdentityKeyMaterial(restored, PASSWORD);
  assert.equal(material.privateJwk.d, identity.privateJwk.d);
  assert.equal(material.recoveryPrivateJwk.d, identity.recoveryPrivateJwk.d);
});

test('backup rejects or skips Wallet Identity material whose private and public keys do not match', async () => {
  await clearAllData();
  const { wallet, mainAccount } = await createHDWallet('Primary', PASSWORD);
  await saveWallet(wallet);
  await saveAccount(mainAccount);

  const identity = await createWalletIdentity();
  const identityId = identity.document.walletIdentityId;
  await saveEncryptedIdentity(identityId, {
    ...identity,
    publicJwk: {
      ...identity.publicJwk,
      x: identity.recoveryPublicJwk.x
    }
  }, PASSWORD);

  const rejectedExport = await handleExportAccountsFile(PASSWORD);
  assert.equal(rejectedExport.success, false);
  assert.match(rejectedExport.error, /控制密钥与公钥不匹配/);

  await saveEncryptedIdentity(identityId, identity, PASSWORD);
  const validExport = await handleExportAccountsFile(PASSWORD);
  assert.equal(validExport.success, true);
  const payload = await decryptObject(validExport.file.ciphertext, PASSWORD);
  payload.identities[0].publicJwk.x = identity.recoveryPublicJwk.x;
  payload.selectedIdentityId = identityId;
  const tamperedFile = {
    ...validExport.file,
    ciphertext: await encryptObject(payload, PASSWORD)
  };

  await clearAllData();
  const rejected = await handleImportAccountsFile(tamperedFile, PASSWORD);
  assert.equal(rejected.success, false);
  assert.deepEqual(await getWallets(), {});
  const imported = await handleImportAccountsFile(tamperedFile, PASSWORD, { skipInvalidIdentities: true });
  assert.equal(imported.success, true);
  assert.equal(imported.imported, 1);
  assert.equal(imported.importedIdentities, 0);
  assert.equal(imported.skippedIdentities, 1);
  assert.equal(imported.warnings.length, 1);
  assert.equal(await getIdentity(identityId), null);
});

async function createLegacyIdentityPasswordBackup() {
  await clearAllData();
  const { wallet, mainAccount } = await createHDWallet('Primary', PASSWORD);
  await saveWallet(wallet);
  await saveAccount(mainAccount);

  const identity = await createWalletIdentity();
  const identityId = identity.document.walletIdentityId;
  await saveEncryptedIdentity(identityId, identity, LEGACY_IDENTITY_PASSWORD);
  const legacyIdentityRecord = await getIdentity(identityId);

  const repairedExport = await handleExportAccountsFile(PASSWORD, '', {
    identityPassword: LEGACY_IDENTITY_PASSWORD
  });
  assert.equal(repairedExport.success, true);
  const payload = await decryptObject(repairedExport.file.ciphertext, PASSWORD);
  payload.identities = [legacyIdentityRecord];
  return {
    identity,
    identityId,
    file: {
      ...repairedExport.file,
      ciphertext: await encryptObject(payload, PASSWORD)
    }
  };
}

test('export requests the previous wallet password and re-wraps legacy Identity material', async () => {
  const { identity, identityId } = await createLegacyIdentityPasswordBackup();

  const withoutLegacyPassword = await handleExportAccountsFile(PASSWORD);
  assert.equal(withoutLegacyPassword.success, false);
  assert.equal(withoutLegacyPassword.requirePassword, true);
  assert.equal(withoutLegacyPassword.identityPasswordRequired, true);

  const withWrongLegacyPassword = await handleExportAccountsFile(PASSWORD, '', {
    identityPassword: 'Wrong-Old-Pass-789'
  });
  assert.equal(withWrongLegacyPassword.success, false);
  assert.equal(withWrongLegacyPassword.requirePassword, true);

  const repaired = await handleExportAccountsFile(PASSWORD, '', {
    identityPassword: LEGACY_IDENTITY_PASSWORD
  });
  assert.equal(repaired.success, true);
  assert.equal(repaired.repairedIdentities, 1);
  const repairedPayload = await decryptObject(repaired.file.ciphertext, PASSWORD);
  assert.equal(repairedPayload.identities[0].privateJwk, undefined);
  assert.equal(repairedPayload.identities[0].recoveryPrivateJwk, undefined);

  await clearAllData();
  const imported = await handleImportAccountsFile(repaired.file, PASSWORD);
  assert.equal(imported.success, true);
  assert.equal(imported.importedIdentities, 1);
  const restored = await getIdentity(identityId);
  const material = await decryptIdentityKeyMaterial(restored, PASSWORD);
  assert.equal(material.privateJwk.d, identity.privateJwk.d);
  await assert.rejects(() => decryptIdentityKeyMaterial(restored, LEGACY_IDENTITY_PASSWORD));
});

test('legacy v2 backup restores Identity with the previous wallet password and re-wraps it', async () => {
  const { identity, identityId, file } = await createLegacyIdentityPasswordBackup();
  await clearAllData();

  const requiresLegacyPassword = await handleImportAccountsFile(file, LOCAL_PASSWORD, { backupPassword: PASSWORD });
  assert.equal(requiresLegacyPassword.success, false);
  assert.equal(requiresLegacyPassword.requirePassword, true);
  assert.equal((await getAccountList()).length, 0, '请求旧密码前不得写入钱包账户');

  const imported = await handleImportAccountsFile(file, LOCAL_PASSWORD, {
    backupPassword: PASSWORD,
    identityPassword: LEGACY_IDENTITY_PASSWORD
  });
  assert.equal(imported.success, true);
  assert.equal(imported.imported, 1);
  assert.equal(imported.importedIdentities, 1);
  assert.equal(imported.skippedIdentities, 0);
  assert.deepEqual(imported.warnings, []);

  const restored = await getIdentity(identityId);
  const material = await decryptIdentityKeyMaterial(restored, LOCAL_PASSWORD);
  assert.equal(material.privateJwk.d, identity.privateJwk.d);
  await assert.rejects(() => decryptIdentityKeyMaterial(restored, LEGACY_IDENTITY_PASSWORD));
});

test('legacy v2 backup can skip an unreadable Identity and still restore wallet accounts', async () => {
  const { identityId, file } = await createLegacyIdentityPasswordBackup();
  await clearAllData();

  const imported = await handleImportAccountsFile(file, PASSWORD, {
    skipInvalidIdentities: true
  });
  assert.equal(imported.success, true);
  assert.equal(imported.imported, 1);
  assert.equal(imported.importedIdentities, 0);
  assert.equal(imported.skippedIdentities, 1);
  assert.equal(imported.warnings.length, 1);
  assert.match(imported.warnings[0], /Wallet Identity 未恢复/);
  assert.equal(await getIdentity(identityId), null);
  assert.equal((await getAccountList()).length, 1);
});

test('只导一个钱包:文件里只有那个钱包的账户', async () => {
  await clearAllData();
  const hd = await createHDWallet('Primary', PASSWORD);
  await saveWallet(hd.wallet);
  await saveAccount(hd.mainAccount);

  const tron = await importTronPrivateKeyWallet('Tron PK', TEST_PRIVKEY_0, PASSWORD);
  await saveWallet(tron.wallet);
  await saveAccount(tron.mainAccount);

  const all = await handleExportAccountsFile(PASSWORD);
  assert.equal(all.success, true);
  assert.equal(all.walletCount, 2);

  const only = await handleExportAccountsFile(PASSWORD, '', { walletId: hd.wallet.id });
  assert.equal(only.success, true);
  assert.equal(only.walletCount, 1, '只导一个钱包');
  assert.equal(only.accountCount, 1);

  const payload = await decryptObject(only.file.ciphertext, PASSWORD);
  assert.equal(payload.wallets.length, 1);
  assert.equal(payload.wallets[0].accounts[0].address, hd.mainAccount.address);
  assert.equal(payload.wallets[0].accounts[0].namespace, 'eip155');
});

test('只导一个钱包时一起导出并恢复绑定该钱包地址的 Wallet Identity', async () => {
  await clearAllData();
  const { wallet, mainAccount } = await createHDWallet('Identity wallet', PASSWORD);
  await saveWallet(wallet);
  await saveAccount(mainAccount);
  const identity = await createWalletIdentity();
  const identityId = identity.document.walletIdentityId;
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const walletCredential = `${encode({ alg: 'none' })}.${encode({ vc: {
    type: ['VerifiableCredential', 'WalletAccountCredential'],
    credentialSubject: {
      id: identity.document.id,
      chainKey: mainAccount.chainKey,
      address: mainAccount.address
    }
  } })}.signature`;
  await saveEncryptedIdentity(identityId, {
    ...identity,
    credentials: [{ credential: walletCredential, type: ['VerifiableCredential', 'WalletAccountCredential'] }]
  }, PASSWORD);
  await saveIdentityCredentials(identityId, [{ credential: walletCredential, type: ['VerifiableCredential', 'WalletAccountCredential'] }]);

  const exported = await handleExportAccountsFile(PASSWORD, 'http://localhost:8100', { walletId: wallet.id });
  assert.equal(exported.success, true);
  assert.equal(exported.identityCount, 1);
  const payload = await decryptObject(exported.file.ciphertext, PASSWORD);
  assert.equal(payload.wallets.length, 1);
  assert.equal(payload.wallets[0].name, wallet.name);
  assert.equal(payload.selectedAddress, mainAccount.address);
  assert.equal(payload.selectedIdentityId, identityId);
  assert.equal(payload.identityEndpoint, 'http://localhost:8100');
  assert.deepEqual(payload.identities[0].credentials[0], {
    credential: walletCredential,
    type: ['VerifiableCredential', 'WalletAccountCredential']
  });

  await clearAllData();
  const imported = await handleImportAccountsFile(exported.file, PASSWORD);
  assert.equal(imported.success, true);
  assert.equal(imported.importedIdentities, 1);
  const restoredIdentity = await getIdentity(identityId);
  assert.deepEqual(restoredIdentity.credentials[0], payload.identities[0].credentials[0]);
});

test('只导一个钱包:不存在的钱包 id 要报错,不是静默导出全部', async () => {
  await clearAllData();
  const hd = await createHDWallet('Primary', PASSWORD);
  await saveWallet(hd.wallet);
  await saveAccount(hd.mainAccount);

  const res = await handleExportAccountsFile(PASSWORD, '', { walletId: 'no-such-wallet' });
  assert.equal(res.success, false);
  assert.match(res.error, /没有可导出的本地账户/);
});
const ops = await import('../js/background/operations/wallet.js');

async function seedSnapshot() {
  await clearAllData();
  const { wallet, mainAccount } = await createHDWallet('Main', PASSWORD);
  const child = await deriveSubAccount(wallet, 1, 'Second', PASSWORD);
  await saveWallet({ ...wallet, accountCount: 2 });
  await saveAccount(mainAccount);
  await saveAccount(child);
  const identity = await createWalletIdentity();
  await saveEncryptedIdentity(identity.document.walletIdentityId, identity, PASSWORD);
  return { wallet, mainAccount, child };
}

function contents() {
  const data = chrome.storage.local._data;
  return structuredClone(Object.fromEntries(['wallets','accounts','wallet_identities','selected_wallet_identity_id',
    'current_account_id','custody_bases','mpc_device_keys','mpc_wire_state_encryption_key'].map(k => [k, data[k]])));
}

test('改密、删除、导出遇到一次读取失败时保留全部钱包和身份', async () => {
  const { child } = await seedSnapshot();
  const before = contents();
  const storage = chrome.storage.local;
  const get = storage.get;
  for (const [key, action] of [
    ['wallet_identities', () => ops.changePassword(PASSWORD, LOCAL_PASSWORD)],
    ['accounts', () => ops.handleDeleteAccount(child.id, PASSWORD)],
    ['wallet_identities', () => handleExportAccountsFile(PASSWORD)],
    ['accounts', () => handleExportAccountsFile(PASSWORD)],
  ]) {
    let failed = false;
    storage.get = async function(keys) {
      if (!failed && [keys].flat().includes(key)) {
        failed = true;
        throw new Error('fixture read failure');
      }
      return get.call(this, keys);
    };
    try {
      const result = await action().catch(error => ({ success: false, error: error.message }));
      assert.equal(failed, true);
      assert.equal(result.success, false);
      assert.deepEqual(contents(), before);
    } finally { storage.get = get; }
  }
  assert.equal((await handleExportAccountsFile(PASSWORD)).accountCount, 2);
});

test('文件末尾账户地址不一致或整批写入失败，已有钱包、账户和身份原样保留', async () => {
  await seedSnapshot();
  const { file } = await handleExportAccountsFile(PASSWORD);
  const payload = await decryptObject(file.ciphertext, PASSWORD);
  payload.wallets[0].accounts[1].address = payload.wallets[0].accounts[0].address;
  await seedSnapshot();
  const before = contents();
  const bad = await handleImportAccountsFile({ ...file, ciphertext: await encryptObject(payload, PASSWORD) }, PASSWORD);
  assert.equal(bad.success, false);
  assert.deepEqual(contents(), before);
  const storage = chrome.storage.local;
  const set = storage.set;
  let writes = 0;
  storage.set = async items => {
    writes++;
    assert.ok(items.wallets && items.accounts && items.wallet_identities);
    throw new Error('fixture write failure');
  };
  try {
    const failed = await handleImportAccountsFile(file, PASSWORD);
    assert.equal(failed.success, false);
    assert.match(failed.error, /fixture write failure/);
    assert.equal(writes, 1);
    assert.deepEqual(contents(), before);
  } finally { storage.set = set; }
});

test('删除主账户后备份和恢复只派生剩余索引', async () => {
  const { mainAccount, child } = await seedSnapshot();
  assert.equal((await ops.handleDeleteAccount(mainAccount.id, PASSWORD)).success, true);
  const { file, accountCount } = await handleExportAccountsFile(PASSWORD);
  assert.equal(accountCount, 1);
  await clearAllData();
  const result = await handleImportAccountsFile(file, PASSWORD);
  assert.equal(result.success, true, result.error);
  assert.deepEqual((await getAccountList()).map(a => [a.index, a.address]), [[1, child.address]]);
});

test('并发添加子账户不能重复报告同一索引成功，旧快照无法提交', async () => {
  const { wallet } = await seedSnapshot();
  const { readWalletSnapshot, commitWalletSnapshot } = await import('../js/background/wallet-snapshot.js');
  const stale = await readWalletSnapshot();
  const results = await Promise.all(['A','B'].map(name => ops.handleCreateSubAccount(wallet.id, name, PASSWORD)));
  const saved = results.filter(r => r.success);
  assert.ok(saved.length >= 1);
  const accounts = await getAccountList();
  assert.equal(accounts.length, 2 + saved.length);
  assert.equal(new Set(accounts.map(a => a.index)).size, accounts.length);
  const before = contents();
  stale.wallets[wallet.id].name = 'stale';
  await assert.rejects(commitWalletSnapshot(stale), /资料已变更/);
  assert.deepEqual(contents(), before);
});

test('旧版索引高水位 accountCount 不会阻止稀疏 HD 钱包导出或继续添加账户', async () => {
  await clearAllData();
  const { wallet, mainAccount } = await createHDWallet('Sparse', PASSWORD);
  const thirdIndex = await deriveSubAccount(wallet, 2, 'Third', PASSWORD);
  await saveWallet({ ...wallet, accountCount: 3 });
  await saveAccount(mainAccount);
  await saveAccount(thirdIndex);

  const { readWalletSnapshot } = await import('../js/background/wallet-snapshot.js');
  const snapshot = await readWalletSnapshot();
  assert.equal(snapshot.wallets[wallet.id].accountCount, 2);
  assert.deepEqual(Object.values(snapshot.accounts).map(account => account.index).sort(), [0, 2]);

  const exported = await handleExportAccountsFile(PASSWORD);
  assert.equal(exported.success, true, exported.error);
  assert.equal(exported.accountCount, 2);

  const added = await ops.handleCreateSubAccount(wallet.id, 'Fourth', PASSWORD);
  assert.equal(added.success, true, added.error);
  assert.equal(added.account.index, 3);
  assert.equal((await getWallets())[wallet.id].accountCount, 3);
});

test('恢复会补齐旧设备身份材料，同时保留本机凭证和本地显示资料', async () => {
  await seedSnapshot();
  const identities = chrome.storage.local._data.wallet_identities;
  const [identityId] = Object.keys(identities);
  const original = structuredClone(identities[identityId]);
  const originalKeys = await decryptIdentityKeyMaterial(original, PASSWORD);
  original.credentials = [{ credential: 'cloud-credential' }];
  identities[identityId] = original;
  const { file } = await handleExportAccountsFile(PASSWORD);

  // Simulate an older device that has the identity/profile but is missing its
  // encrypted controller key material after a delayed or partial restore.
  identities[identityId] = {
    document: { id: original.document.id, walletIdentityId: identityId },
    credentials: [{ credential: 'device-only-credential' }],
    localLabel: '设备 B 的显示名'
  };
  const restored = await handleImportAccountsFile(file, PASSWORD);
  assert.equal(restored.success, true, restored.error);
  const recovered = chrome.storage.local._data.wallet_identities[identityId];
  assert.ok(recovered.encryptedKeyMaterial);
  assert.equal(recovered.localLabel, '设备 B 的显示名');
  assert.ok(recovered.document.controllers.length > 0);
  assert.deepEqual(
    recovered.credentials.map(item => item.credential).sort(),
    ['cloud-credential', 'device-only-credential'].sort(),
  );
  assert.deepEqual(await decryptIdentityKeyMaterial(recovered, PASSWORD), originalKeys);
});

test('同一备份重复包含钱包时只恢复一份且账户不重复', async () => {
  await seedSnapshot();
  const { file } = await handleExportAccountsFile(PASSWORD);
  const payload = await decryptObject(file.ciphertext, PASSWORD);
  payload.wallets.push(structuredClone(payload.wallets[0]));
  await clearAllData();

  const result = await handleImportAccountsFile({
    ...file,
    ciphertext: await encryptObject(payload, PASSWORD)
  }, PASSWORD);
  assert.equal(result.success, true, result.error);
  assert.equal(Object.keys(await getWallets()).length, 1);
  assert.equal((await getAccountList()).length, 2);
  assert.deepEqual((await getAccountList()).map(item => item.index).sort(), [0, 1]);
});

test('稀疏备份恢复到相同助记词的现有钱包时按派生路径补齐', async () => {
  await clearAllData();
  const mnemonic = 'test test test test test test test test test test test junk';
  const source = await importHDWallet('Source', mnemonic, PASSWORD);
  const sourceThird = await deriveSubAccount(source.wallet, 2, 'Source third', PASSWORD);
  await saveWallet({ ...source.wallet, accountCount: 2 });
  await saveAccount(source.mainAccount);
  await saveAccount(sourceThird);
  const { file } = await handleExportAccountsFile(PASSWORD, '', { walletId: source.wallet.id });
  const payload = await decryptObject(file.ciphertext, PASSWORD);
  payload.wallets[0].accounts = payload.wallets[0].accounts.filter(item => item.index === 2);
  payload.selectedAddress = sourceThird.address;

  await clearAllData();
  const local = await importHDWallet('Existing', mnemonic, PASSWORD);
  await saveWallet(local.wallet);
  await saveAccount(local.mainAccount);

  const result = await handleImportAccountsFile({
    ...file,
    ciphertext: await encryptObject(payload, PASSWORD)
  }, PASSWORD);
  assert.equal(result.success, true, result.error);
  assert.equal(Object.keys(await getWallets()).length, 1);
  const accounts = await getAccountList();
  assert.deepEqual(accounts.map(item => item.index).sort(), [0, 2]);
  assert.equal(accounts.find(item => item.index === 2).address, sourceThird.address);
  const selected = await chrome.storage.local.get('current_account_id');
  assert.equal(accounts.find(item => item.id === selected.current_account_id)?.index, 2);
});

test('相同助记词但不同链的钱包不会被稀疏恢复合并', async () => {
  await clearAllData();
  const mnemonic = 'test test test test test test test test test test test junk';
  const source = await importHDWallet('EVM source', mnemonic, PASSWORD);
  const sourceSubAccount = await deriveSubAccount(source.wallet, 2, 'EVM third', PASSWORD);
  await saveWallet({ ...source.wallet, accountCount: 1 });
  await saveAccount(sourceSubAccount);
  const { file } = await handleExportAccountsFile(PASSWORD, '', { walletId: source.wallet.id });

  await clearAllData();
  const localTron = await handleImportTronHDWallet('Existing Tron', mnemonic, PASSWORD);
  assert.equal(localTron.success, true, localTron.error);
  const result = await handleImportAccountsFile(file, PASSWORD);

  assert.equal(result.success, true, result.error);
  assert.equal(Object.keys(await getWallets()).length, 2);
  const accounts = await getAccountList();
  assert.equal(accounts.length, 2);
  assert.equal(accounts.find(item => item.namespace === 'tron')?.walletId, localTron.wallet.id);
  assert.equal(accounts.find(item => item.namespace === 'eip155')?.walletId === localTron.wallet.id, false);
});

test('旧文件缺少本机凭证时提示差异，不切换身份服务或改变同步版本', async () => {
  const { wallet, mainAccount } = await seedSnapshot();
  const data = chrome.storage.local._data;
  const [identityId] = Object.keys(data.wallet_identities);
  data.current_account_id = mainAccount.id;
  data.selected_wallet_identity_id = identityId;
  data.custody_bases = { [JSON.stringify(['fixture', wallet.id])]: { updatedAt: 'v2', digest: 'local' } };
  const identity = data.wallet_identities[identityId];
  identity.credentials = [{ credential: 'shared', label: 'original' }];
  const { file } = await handleExportAccountsFile(PASSWORD, 'http://localhost:8100');
  identity.credentials.unshift({ jwt: 'local-only' });
  const before = contents();
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await handleImportAccountsFile(file, PASSWORD);
    assert.equal(result.success, true, result.error);
    assert.match(result.warnings.join(' '), /已保留本机资料/);
    assert.equal(result.identityEndpoint, undefined);
    assert.deepEqual(contents(), before);
  }
  data.wallet_identities[identityId].credentials = [{ credential: 'shared', label: 'local' }];
  const modified = contents();
  const result = await handleImportAccountsFile(file, PASSWORD);
  assert.equal(result.success, true, result.error);
  assert.match(result.warnings.join(' '), /已保留本机资料/);
  assert.deepEqual(contents(), modified);
});

test('只剩子账户的设备从另一台设备补回主账户，保留本机钱包 ID 和密码', async () => {
  await clearAllData();
  const mnemonic = 'test test test test test test test test test test test junk';
  const source = await importHDWallet('Source', mnemonic, PASSWORD);
  await saveWallet(source.wallet);
  await saveAccount(source.mainAccount);
  const { file } = await handleExportAccountsFile(PASSWORD);
  await clearAllData();
  const target = await importHDWallet('Local', mnemonic, LOCAL_PASSWORD);
  const child = await deriveSubAccount(target.wallet, 2, 'Third', LOCAL_PASSWORD);
  await saveWallet(target.wallet);
  await saveAccount(child);
  for (const imported of [1, 0]) {
    const restored = await handleImportAccountsFile(file, LOCAL_PASSWORD, { backupPassword: PASSWORD });
    assert.equal(restored.success, true, restored.error);
    assert.equal(restored.imported, imported);
    assert.deepEqual(Object.keys(await getWallets()), [target.wallet.id]);
    const rows = await getAccountList();
    assert.deepEqual(rows.map(a => a.index).sort(), [0, 2]);
    const main = rows.find(a => a.index === 0);
    assert.equal(main.id, target.mainAccount.id);
    assert.equal(main.walletId, target.wallet.id);
    assert.equal(main.address, source.mainAccount.address);
    assert.equal(await getAccountPrivateKey(main, LOCAL_PASSWORD), await getAccountPrivateKey(source.mainAccount, PASSWORD));
  }
});
