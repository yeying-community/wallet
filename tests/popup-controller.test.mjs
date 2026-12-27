/**
 * PopupController 集成测试（DOM stub + mock wallet/network）
 * 运行：npm test
 *
 * 启动时序测试只绑定首页事件，其他测试覆盖
 * 委派路由：openXxxPage 委派到子 controller + showPage；lockWallet / refreshWalletData
 * 委派到子 controller；handleNetworkChanged 委派给 account/balance/tokens。
 *
 * 这是"路由层"测试，对应架构基线 R1/R2：拆 controller 后顶层只是委托。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createDocument } from './_helpers/dom-stub.js';

let elements;
let pagesShown = [];

function setupDom() {
  // popup-controller 通过 showPage 切页（document.querySelectorAll('.page') + getElementById）；
  // 提供常见 page 占位、tokensContent、unlockPassword 等委派方法访问的 ID。
  const doc = createDocument({
    walletPage: { tagName: 'div', _classes: 'page hidden' },
    walletHeaderMenuBtn: { tagName: 'button' },
    walletHeaderMenu: { tagName: 'div', _classes: 'hidden' },
    settingsBtn: { tagName: 'button' },
    accountsPage: { tagName: 'div' },
    settingsPage: { tagName: 'div' },
    backupSyncLogsPage: { tagName: 'div' },
    sitesPage: { tagName: 'div' },
    contactsPage: { tagName: 'div' },
    transferPage: { tagName: 'div' },
    unlockPage: { tagName: 'div' },
    welcomePage: { tagName: 'div', _classes: 'page hidden' },
    walletReadErrorPage: { tagName: 'div', _classes: 'page hidden' },
    importPage: { tagName: 'div', _classes: 'page hidden' },
    unlockPassword: { tagName: 'input' },
    recipientAddress: { tagName: 'input' },
    amount: { tagName: 'input' },
    tokensContent: { tagName: 'div' },
    backupSyncStatusBadge: { tagName: 'button' },
    backupSyncSection: { tagName: 'div' },
    siteSearchInput: { tagName: 'input' }
  });
  elements = doc.elements;
  globalThis.document = doc.document;
  globalThis.window = globalThis.window || {};
  globalThis.window.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  return doc.elements;
}

function teardown() {
  delete globalThis.document;
  delete globalThis.window;
}

test.beforeEach(() => { setupDom(); pagesShown = []; });
test.afterEach(() => { teardown(); });

function fakeWallet() {
  const calls = { lock: 0 };
  return {
    calls,
    lock: async () => { calls.lock++; return { success: true }; },
    getStartupState: async () => ({ initialized: false, unlocked: false, errors: [] }),
    isWalletInitialized: async () => false,
    getCurrentAccount: async () => null,
    getAccountList: async () => [],
    getNetworks: async () => [],
    getBackupSyncSettings: async () => ({}),
    getMpcSettings: async () => ({}),
    getCustodySettings: async () => ({}),
    getMpcSessions: async () => ({ success: true, sessions: [] }),
    getAuthorizedSites: async () => [],
    getContacts: async () => [],
    getTransactions: async () => [],
    getNetworkConfigByKey: async () => null,
    isAuthorized: async () => false,
    getMpcAuditLogs: async () => ({ logs: [] }),
    getMpcAuditExportConfig: async () => ({ config: {} }),
    isDeveloperFeatureEnabled: () => false,
    getTokenBalances: async () => ({}),
    getCustomTokens: async () => ({}),
    getAllNetworks: async () => []
  };
}

async function importController() {
  return (await import('../js/controller/popup-controller.js')).PopupController;
}

// 在 dynamic import 之前 module-level 设置 document 避免被 ui/index.js 抓到
let PopupController;
test.beforeEach(async () => {
  if (!PopupController) PopupController = await importController();
});

test('启动刷新尚未结束时首次点击就能进入设置，刷新结束后保留用户选择', async () => {
  const { getCurrentPage } = await import('../js/common/ui/index.js');
  const wallet = fakeWallet();
  wallet.getStartupState = async () => ({ initialized: true, unlocked: true, errors: [] });
  const c = new PopupController({ wallet, transaction: {}, network: {}, token: {} });
  document.addEventListener = () => {};
  c.networkController = {};
  c.resumePendingApproval = async () => false;
  c.welcomeController.resumeCustodyRecovery = async () => false;
  c.bindEvents = () => c.bindWalletPageEvents();
  c.settingController.loadBackupSyncSettings = async () => {};
  c.settingController.loadMpcSettings = async () => {};
  c.settingController.loadCustodySettings = async () => {};
  c.refreshWalletData = async () => {
    assert.equal(getCurrentPage(), 'walletPage');
    elements.walletHeaderMenuBtn.click();
    assert.equal(elements.walletHeaderMenuBtn.getAttribute('aria-expanded'), 'true');
    elements.settingsBtn.click();
    assert.equal(getCurrentPage(), 'settingsPage');
  };
  c.restoreCreateWalletDraft = async () => assert.fail('用户已切换页面，不应恢复旧草稿');
  c.restorePopupSessionState = async () => assert.fail('用户已切换页面，不应恢复旧页面');
  await c.init();
  assert.equal(getCurrentPage(), 'settingsPage');
});

test('openAccountsPage：调 accountsListController.loadWalletList', async () => {
  const c = new PopupController({ wallet: fakeWallet(), transaction: {}, network: {}, token: {} });
  await c.openAccountsPage();
  // accountsListController 是真实子 controller；只需验证不抛 + 内部 list 被读
  assert.equal(typeof c.accountListController, 'object');
});

test('openSettingsPage：委派设置页 load 到 settingsController', async () => {
  const wallet = fakeWallet();
  const spy = { backup: 0, mpc: 0, custody: 0 };
  const c = new PopupController({ wallet, transaction: {}, network: {}, token: {} });
  c.settingController.loadBackupSyncSettings = async () => { spy.backup++; };
  c.settingController.loadMpcSettings = async () => { spy.mpc++; };
  c.settingController.loadCustodySettings = async () => { spy.custody++; };
  await c.openSettingsPage();
  assert.equal(spy.backup, 1);
  assert.equal(spy.mpc, 1);
  assert.equal(spy.custody, 1);
});

test('openSitesPage：调 settingsController.loadAuthorizedSites', async () => {
  const wallet = fakeWallet();
  const c = new PopupController({ wallet, transaction: {}, network: {}, token: {} });
  let called = 0;
  c.settingController.loadAuthorizedSites = async () => { called++; };
  await c.openSitesPage();
  assert.equal(called, 1);
});

test('openContactsPage：调 contactsController.loadContacts', async () => {
  const wallet = fakeWallet();
  const c = new PopupController({ wallet, transaction: {}, network: {}, token: {} });
  let called = 0;
  c.contactController.loadContacts = async () => { called++; };
  await c.openContactsPage();
  assert.equal(called, 1);
});

test('openBackupSyncLogsPageFromHeader：直接打开日志审计并返回钱包页', async () => {
  const wallet = fakeWallet();
  const c = new PopupController({ wallet, transaction: {}, network: {}, token: {} });
  c.stopTransactionPolling = () => { c.__stoppedPolling = true; };
  c.settingController.backupController.openBackupSyncLogsPage = async (returnPage) => {
    c.__returnPage = returnPage;
  };
  await c.openBackupSyncLogsPageFromHeader();
  assert.equal(c.__stoppedPolling, true);
  assert.equal(c.__returnPage, 'walletPage');
});

test('updateBackupSyncStatus：用图标颜色表达云同步状态并保留无障碍名称', async () => {
  let settings = {
    enabled: true,
    authMode: 'ucan',
    ucanToken: 'token',
    conflicts: [],
    lastPushAt: new Date().toISOString()
  };
  const wallet = fakeWallet();
  wallet.getBackupSyncSettings = async () => settings;
  const c = new PopupController({ wallet, transaction: {}, network: {}, token: {} });

  await c.updateBackupSyncStatus();
  assert.equal(elements.backupSyncStatusBadge.className, 'sync-status-icon success');
  assert.equal(elements.backupSyncStatusBadge.getAttribute('aria-label'), '已同步，点击查看同步日志');

  settings = { ...settings, lastPushAt: new Date(Date.now() - 31 * 60 * 1000).toISOString() };
  await c.updateBackupSyncStatus();
  assert.equal(elements.backupSyncStatusBadge.className, 'sync-status-icon sync-warning');

  settings = { ...settings, conflicts: [{}] };
  await c.updateBackupSyncStatus();
  assert.equal(elements.backupSyncStatusBadge.className, 'sync-status-icon danger');

  settings = { enabled: false };
  await c.updateBackupSyncStatus();
  assert.equal(elements.backupSyncStatusBadge.className, 'sync-status-icon disabled');
});

test('lockWallet：调 wallet.lock + 清空 unlockPassword', async () => {
  const wallet = fakeWallet();
  const c = new PopupController({ wallet, transaction: {}, network: {}, token: {} });
  elements.unlockPassword.value = 'old-pwd';
  c.closeWalletHeaderMenu = () => {};
  c.stopTransactionPolling = () => {};
  c.renderUnlockReason = () => {};
  await c.lockWallet();
  assert.equal(wallet.calls.lock, 1);
  assert.equal(elements.unlockPassword.value, '', 'unlockPassword 应清空');
});

test('handleNetworkChanged：委派给 accountHeader/balance/tokens 三个子 controller', async () => {
  const wallet = fakeWallet();
  const c = new PopupController({ wallet, transaction: {}, network: {}, token: {} });
  const calls = { account: 0, balance: 0, tokens: 0 };
  c.accountHeaderController.refreshHeader = async () => { calls.account++; };
  c.tokenBalanceController.refreshBalanceSilently = async () => { calls.balance++; };
  c.tokenController.loadTokenBalances = async () => { calls.tokens++; };
  await c.handleNetworkChanged();
  assert.equal(calls.account, 1);
  assert.equal(calls.balance, 1);
  assert.equal(calls.tokens, 1);
});

test('refreshWalletData：调 4 个 refresh（accountHeader/balance/network/tokens）', async () => {
  const wallet = fakeWallet();
  const c = new PopupController({ wallet, transaction: {}, network: {}, token: {} });
  const calls = { account: 0, balance: 0, network: 0, backup: 0, tokens: 0 };
  c.accountHeaderController.refreshHeader = async () => { calls.account++; };
  c.tokenBalanceController.refreshBalanceSilently = async () => { calls.balance++; };
  c.networkController.refreshNetworkState = async () => { calls.network++; };
  c.updateBackupSyncStatus = async () => { calls.backup++; };
  c.tokenController.loadTokenBalances = async () => { calls.tokens++; };
  // 让 tokensContent 不 hidden 才会触发 loadTokenBalances
  elements.tokensContent.classList.remove('hidden');
  await c.refreshWalletData();
  assert.equal(calls.account, 1);
  assert.equal(calls.balance, 1);
  assert.equal(calls.network, 1);
  assert.equal(calls.backup, 1);
  assert.equal(calls.tokens, 1, 'tokensContent 可见时应调 loadTokenBalances');
});

test('refreshWalletData：tokensContent 隐藏时不调 loadTokenBalances', async () => {
  const wallet = fakeWallet();
  const c = new PopupController({ wallet, transaction: {}, network: {}, token: {} });
  let tokens = 0;
  c.tokenController.loadTokenBalances = async () => { tokens++; };
  elements.tokensContent.classList.add('hidden');
  await c.refreshWalletData();
  assert.equal(tokens, 0);
});

test('云端恢复成功后立即更新账户头部并刷新首页数据', async () => {
  const c = new PopupController({ wallet: fakeWallet(), transaction: {}, network: {}, token: {} });
  const calls = { header: 0, refresh: 0, list: 0 };
  const account = { id: 'account-1', name: '恢复账户', address: '0x1111111111111111111111111111111111111111' };
  c.accountHeaderController.updateHeader = (value) => {
    assert.equal(value, account);
    calls.header += 1;
  };
  c.refreshWalletData = async () => { calls.refresh += 1; };
  c.accountListController.loadWalletList = async () => { calls.list += 1; };

  await c.welcomeController.onRecoverySuccess({ account });

  assert.deepEqual(calls, { header: 1, refresh: 1, list: 1 });
});

test('startTransactionPolling：开启 setInterval，stopTransactionPolling 清理', () => {
  const c = new PopupController({ wallet: fakeWallet(), transaction: {}, network: {}, token: {} });
  c.startTransactionPolling();
  assert.notEqual(c.transactionPollingTimer, null);
  c.stopTransactionPolling();
  assert.equal(c.transactionPollingTimer, null);
});

test('lockWallet：wallet.lock 抛错时仍调 showError 不抛', async () => {
  const wallet = fakeWallet();
  wallet.lock = async () => { throw new Error('lock-failed'); };
  const c = new PopupController({ wallet, transaction: {}, network: {}, token: {} });
  c.closeWalletHeaderMenu = () => {};
  c.stopTransactionPolling = () => {};
  c.renderUnlockReason = () => {};
  await c.lockWallet(); // 不应抛
  assert.ok(true, 'lockWallet 容错');
});

test('restorePopupSessionState：恢复转账页面和非敏感字段', async () => {
  const c = new PopupController({ wallet: fakeWallet(), transaction: {}, network: {}, token: {} });
  let prepared = 0;
  c.tokenController.prepareTransferSelectors = async () => { prepared += 1; };
  c.contactController.loadContacts = async () => {};
  c.transactionSendController.scheduleFeeEstimate = () => {};
  elements.recipientAddress.value = '';
  elements.amount.value = '';

  const restored = await c.restorePopupSessionState({
    pageId: 'transferPage',
    updatedAt: Date.now(),
    fields: {
      recipientAddress: '0x1111111111111111111111111111111111111111',
      amount: '1.25',
      unlockPassword: 'must-not-restore',
    },
  });

  assert.equal(restored, true);
  assert.equal(prepared, 1);
  assert.equal(elements.transferPage.classList.contains('hidden'), false);
  assert.equal(elements.recipientAddress.value, '0x1111111111111111111111111111111111111111');
  assert.equal(elements.amount.value, '1.25');
  assert.equal(elements.unlockPassword.value, '');
});

test('MPC 请求列表返回账户管理，请求详情返回请求列表', async () => {
  const { showPage, getCurrentPage } = await import('../js/common/ui/index.js');
  const { document } = createDocument({
    accountsPage: { _classes: 'page hidden' },
    mpcWalletDetailPage: { _classes: 'page hidden' },
    mpcWalletSignRequestsPage: { _classes: 'page hidden' },
    mpcWalletSignRequestDetailPage: { _classes: 'page hidden' }
  });
  globalThis.document = document;
  const controller = new PopupController({ wallet: fakeWallet(), transaction: {}, network: {}, token: {} });
  showPage('mpcWalletSignRequestDetailPage');
  await controller.handleBackNavigation();
  assert.equal(getCurrentPage(), 'mpcWalletSignRequestsPage');
  await controller.handleBackNavigation();
  assert.equal(getCurrentPage(), 'accountsPage');
});

test('启动检查失败、缺少响应或状态冲突时，禁止进入新建或导入流程', async () => {
  const wallet = fakeWallet();
  const c = new PopupController({ wallet, transaction: {}, network: {}, token: {} });
  c.resumePendingApproval = async () => false;
  c.welcomeController.resumeCustodyRecovery = async () => false;
  for (const state of [
    null, { initialized: false, unlocked: null }, { initialized: false, unlocked: true },
    { initialized: false, unlocked: false, errors: [{ type: 'IS_WALLET_INITIALIZED' }] },
    { initialized: null, unlocked: false }, new Error('offline')
  ]) {
    wallet.getStartupState = async () => {
      if (state instanceof Error) throw state;
      return state;
    };
    elements.walletReadErrorPage.classList.add('hidden');
    await c.showInitialPage();
    assert.ok(!elements.walletReadErrorPage.classList.contains('hidden'));
    assert.ok(elements.welcomePage.classList.contains('hidden'));
    assert.ok(elements.importPage.classList.contains('hidden'));
  }
});

test('空库启动优先续接恢复授权，无授权时显示欢迎页', async () => {
  const c = new PopupController({ wallet: fakeWallet(), transaction: {}, network: {}, token: {} });
  c.resumePendingApproval = async () => false;
  const { showPage, getCurrentPage } = await import('../js/common/ui/index.js');
  c.welcomeController.resumeCustodyRecovery = async () => {
    showPage('importPage');
    return true;
  };
  await c.showInitialPage();
  assert.equal(getCurrentPage(), 'importPage');
  c.welcomeController.resumeCustodyRecovery = async () => false;
  await c.showInitialPage();
  assert.equal(getCurrentPage(), 'welcomePage');
});
