import assert from 'node:assert/strict';
import test from 'node:test';

const data = {};

globalThis.chrome = {
  storage: {
    local: {
      async get(keys) {
        await new Promise(resolve => setTimeout(resolve, 5));
        if (keys === null) return structuredClone(data);
        const list = Array.isArray(keys) ? keys : [keys];
        return Object.fromEntries(list.filter(key => key in data).map(key => [key, structuredClone(data[key])]));
      },
      async remove(keys) {
        for (const key of keys) delete data[key];
      },
      async set(items) {
        await new Promise(resolve => setTimeout(resolve, 5));
        Object.assign(data, structuredClone(items));
      }
    },
    onChanged: {
      addListener() {},
      removeListener() {}
    }
  }
};

const { deleteMapItem, getMap, setMapItem, replaceStorage } = await import('../js/storage/storage-base.js');
const { updateUserSetting, updateUserSettings, deleteUserSetting, getUserSettings } = await import('../js/storage/settings-storage.js');

test.beforeEach(() => {
  for (const key of Object.keys(data)) delete data[key];
});

test('同一 Map 的并发写入不会互相覆盖', async () => {
  await Promise.all([
    setMapItem('wallets', 'wallet-1', { name: 'A' }),
    setMapItem('wallets', 'wallet-2', { name: 'B' }),
    setMapItem('wallets', 'wallet-3', { name: 'C' })
  ]);

  assert.deepEqual(await getMap('wallets'), {
    'wallet-1': { name: 'A' },
    'wallet-2': { name: 'B' },
    'wallet-3': { name: 'C' }
  });
});

test('同一 Map 的删除与写入按调用顺序生效', async () => {
  data.wallets = { existing: { name: 'old' } };

  await Promise.all([
    deleteMapItem('wallets', 'existing'),
    setMapItem('wallets', 'new', { name: 'new' })
  ]);

  assert.deepEqual(await getMap('wallets'), { new: { name: 'new' } });
});

test('并发保存弹窗位置、托管状态和删除旧设置不会丢失其他字段', async () => {
  await updateUserSettings({ language: 'zh', obsolete: true });
  await Promise.all([
    updateUserSetting('popupBounds', { width: 380, height: 600 }),
    updateUserSettings({ custodyEnabled: true, custodyLastBackupAt: 123 }),
    deleteUserSetting('obsolete')
  ]);
  assert.deepEqual(await getUserSettings(), {
    language: 'zh', popupBounds: { width: 380, height: 600 }, custodyEnabled: true, custodyLastBackupAt: 123
  });
});

test('整库替换拒绝空备份，写入失败不删除旧数据，成功才删除多余键', async () => {
  const before = { wallets: { original: {} }, accounts: { main: {} }, obsolete: true };
  Object.assign(data, structuredClone(before));
  const next = { wallets: { restored: {} }, accounts: { restored: {} } };
  for (const invalid of [{}, [], 'bad']) await assert.rejects(replaceStorage(invalid), { message: /Invalid backup/ });
  const storage = chrome.storage.local;
  const set = storage.set;
  storage.set = async () => { throw new Error('quota exceeded'); };
  try {
    await assert.rejects(replaceStorage(next), { message: /quota exceeded/ });
    assert.deepEqual(data, before);
  } finally { storage.set = set; }
  await replaceStorage(next);
  assert.deepEqual(data, next);
});
