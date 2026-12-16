import { showPage, showError, showSuccess, showInfo, setPageOrigin, showWaiting, hideWaiting, copyAddressToClipboard, createCopyToastHandler } from '../../common/ui/index.js';
import { shortenAddress, generateAvatar } from '../../common/chain/index.js';
import { escapeHtml } from '../../common/ui/html-ui.js';
import { withTimeoutResult } from '../../common/utils/async-utils.js';
import { TIMEOUTS } from '../../config/timeout-config.js';
import { formatLocaleDateTime } from '../../common/utils/time-utils.js';
import { t } from '../../common/i18n/index.js';
import { clearImportWalletForm } from '../wallet/import-wallet-controller.js';

import {
  IDENTITY_NODE_ENDPOINT_STORAGE_KEY,
  normalizeIdentityNodeEndpoint
} from '../../config/identity-config.js';

// 早先创建的钱包默认名是英文(存在存储里);显示时换成中文类型名,英文界面再由翻译词典译回
/** 账户操作菜单的容器(挂在 document.body 上,固定定位)。 */
function ensureAccountMenu() {
  let menu = document.getElementById('accountActionMenu');
  if (menu) return menu;
  menu = document.createElement('div');
  menu.id = 'accountActionMenu';
  menu.className = 'network-menu account-menu-popup hidden';
  menu.setAttribute('role', 'menu');
  document.body.appendChild(menu);
  return menu;
}

const DEFAULT_WALLET_NAMES = { 'HD Wallet': 'HD 钱包', 'Imported Wallet': '导入的钱包', 'MPC Wallet': 'MPC 钱包' };

function formatMpcCreationError(message) {
  const raw = String(message || '').trim();
  if (!raw) return '钱包创建失败';
  if (/Signature timestamp expired/i.test(raw)) {
    return '请求已过期，请检查协调服务连接后继续创建';
  }
  if (raw.includes('MPC_COMPLETE_KEY_SHARE_NOT_FOUND')) {
    return 'MPC 钱包创建尚未完成，请保持参与方钱包打开并解锁';
  }
  if (raw.includes('MPC_KEYGEN_NOT_COMPLETED')) {
    return 'MPC 钱包密钥生成尚未完成';
  }
  return raw;
}

export class AccountListController {
  constructor({
    wallet,
    onWalletUpdated,
    onOpenAccountDetails,
    onOpenDeleteAccount,
    onOpenCreateAccount,
    onViewMnemonic,
    onViewPrivateKey,
    onExportAccountKeyfile,
    onExportWallet,
    promptPassword
  }) {
    this.wallet = wallet;
    this.onWalletUpdated = onWalletUpdated;
    this.onOpenAccountDetails = onOpenAccountDetails;
    this.onOpenDeleteAccount = onOpenDeleteAccount;
    this.onOpenCreateAccount = onOpenCreateAccount;
    this.onViewMnemonic = onViewMnemonic;
    this.onViewPrivateKey = onViewPrivateKey;
    this.onExportAccountKeyfile = onExportAccountKeyfile;
    this.onExportWallet = onExportWallet;
    this.promptPassword = promptPassword;
    this.mpcWalletsById = new Map();
    this.walletsById = new Map();
    this.accountsById = new Map();
    this.openMenuTrigger = null;
    this.activeMpcWalletId = '';
    this.activeMpcInviteId = '';
    this.pendingMpcInvites = [];
    this.mpcInviteLoadError = '';
    this.mpcSignRequests = [];
    this.mpcRequestLoadId = 0;
    this.mpcRequestWalletId = '';
    this.activeMpcSignRequestId = '';
    this.mpcCreationRetries = new Set();
  }

  bindEvents() {
    // 账户行的「⋯」菜单:菜单本体在 document.body 上(固定定位),
    // 用**委托**绑定——账户列表每次渲染都会整个换掉 innerHTML,逐个元素绑定会丢。
    document.addEventListener('click', (event) => {
      const menu = document.getElementById('accountActionMenu');
      if (!menu || menu.classList.contains('hidden')) return;
      const option = event.target.closest('.network-option');
      if (option && menu.contains(option)) {
        this.handleAccountMenuAction(option.dataset.action, option.dataset.id);
        this.closeAccountMenu();
        return;
      }
      if (event.target.closest('.account-menu-btn')) return;
      this.closeAccountMenu();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      const menu = document.getElementById('accountActionMenu');
      if (menu && !menu.classList.contains('hidden')) this.closeAccountMenu();
    });

    document.getElementById('accountsExportBtn')?.addEventListener('click', () => this.handleExportAccounts());
    const createBtn = document.getElementById('accountsCreateWalletBtn');
    if (createBtn) {
      createBtn.addEventListener('click', () => {
        setPageOrigin('setPasswordPage', 'accounts');
        showPage('setPasswordPage');
        const setPasswordBtn = document.getElementById('setPasswordBtn');
        if (setPasswordBtn) {
          setPasswordBtn.textContent = '创建钱包';
        }
        this.preparePasswordFormForExistingWallet();
      });
    }

    const importBtn = document.getElementById('accountsImportWalletBtn');
    if (importBtn) {
      importBtn.addEventListener('click', () => {
        setPageOrigin('importPage', 'accounts');
        showPage('importPage');
        this.prepareImportFormForExistingWallet();
      });
    }

    document.getElementById('refreshMpcWalletDetailBtn')?.addEventListener('click', () => {
      void this.refreshMpcWalletDetail({ localOnly: false });
    });
    document.getElementById('mpcWalletSignRequestsBtn')?.addEventListener('click', () => {
      void this.openMpcWalletSignRequestsPage();
    });
    document.getElementById('refreshMpcWalletSignRequestsBtn')?.addEventListener('click', () => {
      void this.loadMpcWalletSignRequests({ showToast: true });
    });
    document.getElementById('mpcWalletDetailCopyAddressBtn')?.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      void this.handleMpcWalletAddressCopy();
    });
    document.getElementById('cancelMpcWalletCreationBtn')?.addEventListener('click', () => {
      void this.handleCancelMpcWalletCreation();
    });
    document.getElementById('continueMpcWalletCreationBtn')?.addEventListener('click', () => {
      void this.handleContinueMpcWalletCreation();
    });
    if (!this.mpcStorageListener && globalThis.chrome?.storage?.onChanged) {
      this.mpcStorageListener = (changes, area) => {
        if (area !== 'local' || !['mpc_wallets', 'mpc_sessions', 'mpc_audit_logs', 'mpc_sign_requests'].some(key => changes[key])) return;
        clearTimeout(this.mpcStorageRefreshTimer);
        this.mpcStorageRefreshTimer = setTimeout(() => {
          const visible = id => {
            const page = document.getElementById(id);
            return page && !page.classList.contains('hidden');
          };
          if (visible('mpcWalletDetailPage')) void this.refreshMpcWalletDetail({ localOnly: true, silent: true });
          if (visible('mpcWalletSignRequestsPage') || visible('mpcWalletSignRequestDetailPage')) {
            void this.loadMpcWalletSignRequests({ localOnly: true });
          }
        }, 150);
      };
      chrome.storage.onChanged.addListener(this.mpcStorageListener);
      globalThis.window?.addEventListener?.('pagehide', () => {
        chrome.storage.onChanged.removeListener(this.mpcStorageListener);
        clearTimeout(this.mpcStorageRefreshTimer);
      }, { once: true });
    }
  }

  /**
   * 导出账户备份文件。
   * @param {string} [walletId] - 给了就只导这一个钱包(「⋯」菜单里单个钱包的「加密导出」);
   *                             不给就导全部(页面头部「导出钱包」)。
   */
  async handleExportAccounts(walletId = '') {
    if (!this.promptPassword) return;
    const onlyWallet = String(walletId || '').trim();
    const walletName = onlyWallet
      ? (this.walletsById.get(onlyWallet)?.name || t('wallet.exportOneWalletFallbackName'))
      : '';
    const password = await this.promptPassword({
      title: onlyWallet ? t('wallet.exportOneWalletTitle', { name: walletName }) : '导出所有账户',
      confirmText: '加密导出',
      placeholder: '输入当前钱包密码',
      onConfirm: async (value) => {
        if (!value || value.length < 8) throw new Error('密码至少需要8位字符');
      }
    });
    if (!password) return;
    try {
      showWaiting();
      let storedIdentityEndpoint = '';
      try { storedIdentityEndpoint = globalThis.localStorage?.getItem(IDENTITY_NODE_ENDPOINT_STORAGE_KEY) || ''; } catch { /* storage may be unavailable */ }
      const identityEndpoint = normalizeIdentityNodeEndpoint(
        document.getElementById('walletIdentityEndpointInput')?.value
          || storedIdentityEndpoint
      );
      let result;
      try {
        result = await this.wallet.exportAccountsFile(password, identityEndpoint, { walletId: onlyWallet });
      } catch (error) {
        if (!error?.requirePassword) throw error;
        hideWaiting();
        const legacyPassword = await this.promptPassword({
          title: '恢复 Wallet Identity',
          confirmText: '修复并导出',
          placeholder: '输入修改前的钱包密码',
          onConfirm: async (value) => {
            if (!value || value.length < 8) throw new Error('旧钱包密码至少需要8位字符');
            result = await this.wallet.exportAccountsFile(password, identityEndpoint, { walletId: onlyWallet, identityPassword: value });
          }
        });
        if (!legacyPassword || !result) return;
      }
      const blob = new Blob([JSON.stringify(result.file, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `yeying-accounts-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      showSuccess(result.repairedIdentities > 0
        ? `已修复 ${result.repairedIdentities} 个 Wallet Identity，并加密导出 ${result.accountCount} 个账户`
        : `已加密导出 ${result.accountCount} 个账户`);
    } catch (error) {
      showError('导出失败: ' + (error?.message || '未知错误'));
    } finally {
      hideWaiting();
    }
  }

  preparePasswordFormForExistingWallet() {
    const hint = document.getElementById('setPasswordHint');
    const walletTypeGroup = document.getElementById('createWalletTypeGroup');
    const walletTypeSelect = document.getElementById('createWalletTypeSelect');
    const mpcFields = document.getElementById('mpcCreateWalletFields');
    const mpcResult = document.getElementById('mpcCreateWalletResult');
    const setPasswordBtn = document.getElementById('setPasswordBtn');

    if (hint) {
      hint.textContent = '请填写钱包名称';
    }
    if (walletTypeGroup) {
      walletTypeGroup.classList.remove('hidden');
    }
    if (walletTypeSelect) {
      walletTypeSelect.value = 'hd';
      walletTypeSelect.dispatchEvent(new Event('change'));
    }
    if (mpcFields) {
      mpcFields.classList.add('hidden');
    }
    if (mpcResult) {
      mpcResult.textContent = '-';
      mpcResult.classList.add('hidden');
    }
    if (setPasswordBtn) {
      setPasswordBtn.textContent = '创建钱包';
    }
  }

  prepareImportFormForExistingWallet() {
    const passwordLabel = document.getElementById('importPasswordLabel');
    const passwordInput = document.getElementById('importWalletPassword');

    if (passwordLabel) {
      passwordLabel.textContent = '当前本机钱包密码';
    }
    if (passwordInput) {
      passwordInput.placeholder = '输入当前密码';
    }
    clearImportWalletForm();
  }

  async loadWalletList() {
    try {
      const wallets = await this.wallet.getWalletList();
      this.renderLoadedWalletList(wallets);
      void this.loadPendingMpcInvites().then(() => this.renderLoadedWalletList(wallets));
    } catch (error) {
      console.error('[AccountListController] 加载钱包列表失败:', error);
      this.renderWalletList([]);
    }
  }

  renderLoadedWalletList(wallets) {
    this.renderWalletList(
      wallets,
      (id) => this.onOpenAccountDetails?.(id),
      (id) => this.onOpenDeleteAccount?.(id),
      (walletId) => this.onOpenCreateAccount?.(walletId),
      (walletId) => this.onViewMnemonic?.(walletId),
      (accountId) => this.onViewPrivateKey?.(accountId),
      this.pendingMpcInvites,
      (accountId) => this.onExportAccountKeyfile?.(accountId),
      (walletId) => this.onExportWallet?.(walletId)
    );
  }

  async loadPendingMpcInvites() {
    if (typeof this.wallet.listMpcInvites !== 'function') {
      this.pendingMpcInvites = [];
      this.mpcInviteLoadError = '';
      return [];
    }
    try {
      const result = await this.wallet.listMpcInvites({ unreadOnly: true, pageSize: 20 });
      if (!result?.success) throw new Error(result?.error || '加载 MPC 邀请失败');
      this.pendingMpcInvites = Array.isArray(result.items) ? result.items : [];
      this.mpcInviteLoadError = '';
    } catch (error) {
      console.error('[AccountListController] 加载 MPC 邀请失败:', error);
      this.pendingMpcInvites = [];
      const message = String(error?.message || '').trim();
      this.mpcInviteLoadError = /root issuer mismatch|ucan|401|unauthorized/i.test(message)
        ? 'MPC 授权已失效，请重新解锁钱包后再试'
        : 'MPC 邀请加载失败，请检查协调器服务和授权设置';
    }
    return this.pendingMpcInvites;
  }

  async handleSelectAccount(accountId) {
    try {
      showWaiting();
      await this.wallet.switchAccount(accountId);

      showPage('walletPage');
      await this.refreshWalletData();
      hideWaiting();
    } catch (error) {
      if (error?.requirePassword && this.promptPassword) {
        hideWaiting();
        const password = await this.promptPassword({
          title: '切换账户',
          confirmText: '确认切换',
          placeholder: '输入密码',
          onConfirm: async (password) => {
            if (!password || password.length < 8) {
              throw new Error('密码至少需要8位字符');
            }
          }
        });
        if (!password) {
          return;
        }
        showWaiting();
        try {
          await this.wallet.switchAccount(accountId, password);
          showPage('walletPage');
          await this.refreshWalletData();
        } catch (err) {
          if (err?.requirePassword || /password/i.test(err?.message || '')) {
            showError('密码错误');
          } else {
            showError('切换失败: ' + (err?.message || '切换失败'));
          }
        } finally {
          hideWaiting();
        }
        return;
      }

      console.error('[AccountListController] 切换账户失败:', error);
      const message = error?.requirePassword
        ? '请输入密码以继续切换账户'
        : error?.message || '切换失败';
      showError('切换失败: ' + message);
    }
  }

  async refreshWalletData() {
    if (this.onWalletUpdated) {
      await this.onWalletUpdated();
    }
  }

  renderWalletList(wallets, onAccountDetails, onAccountDelete, onAddAccount, onViewMnemonic, onViewPrivateKey, pendingMpcInvites = this.pendingMpcInvites, onExportAccountKeyfile = this.onExportAccountKeyfile, onExportWallet = this.onExportWallet) {
    const container = document.getElementById('walletList');
    if (!container) return;

    const normalizedWallets = Array.isArray(wallets) ? wallets : [];
    const invites = Array.isArray(pendingMpcInvites) ? pendingMpcInvites : [];
    this.pendingMpcInvites = invites;
    this.mpcWalletsById = new Map(
      normalizedWallets.filter(wallet => wallet?.type === 'mpc' && wallet?.id).map(wallet => [wallet.id, wallet])
    );
    // 账户菜单要按账户类型决定给哪些项,所以渲染时把索引留着
    this.walletsById = new Map(normalizedWallets.filter(w => w?.id).map(w => [w.id, w]));
    this.accountsById = new Map();
    for (const w of normalizedWallets) {
      for (const a of (Array.isArray(w?.accounts) ? w.accounts : [])) {
        if (a?.id) this.accountsById.set(a.id, a);
      }
    }

    const inviteErrorHtml = this.renderMpcInviteLoadError();
    if (normalizedWallets.length === 0 && invites.length === 0) {
      container.innerHTML = `
      ${inviteErrorHtml}
      <div class="empty-wallet-state">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M20 7h-3a2 2 0 0 1-2-2V2"></path>
          <path d="M9 18a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h7l4 4v10a2 2 0 0 1-2 2Z"></path>
        </svg>
        <p>暂无钱包</p>
        <p style="font-size: 12px; margin-top: 8px;">使用顶部按钮创建或导入钱包</p>
      </div>
    `;
      this.bindMpcInviteRetry();
      return;
    }

    const inviteCards = invites.map(invite => this.renderPendingMpcInviteCard(invite)).join('');
    const walletCards = normalizedWallets.map(wallet => {
      const type = wallet.type || 'hd';
      const isHd = type === 'hd';
      const canDeriveAccounts = isHd && Boolean(wallet.encryptedMnemonic);
      const isImported = type === 'imported';
      const isMpc = type === 'mpc';
      const walletLabel = isMpc ? 'MPC 钱包' : (isHd ? 'HD 钱包' : '导入的钱包');
      // 早先创建的钱包默认名是英文(存储里的数据,不改),显示时换成按界面语言翻译的类型名
      const storedName = String(wallet.name || '').trim();
      const walletName = DEFAULT_WALLET_NAMES[storedName] || storedName || walletLabel;
      const walletIcon = isMpc ? '🧩' : (isHd ? '🔑' : '📥');
      const accounts = Array.isArray(wallet.accounts) ? wallet.accounts : [];
      const canExportWallet = accounts.length > 0
        && (type === 'imported' || canDeriveAccounts);
      const exportLabel = escapeHtml(t('account.menu.exportWallet'));
      const mpcThreshold = Number(wallet.threshold || 0);
      const mpcParticipantCount = Array.isArray(wallet.participants) ? wallet.participants.length : 0;
      const mpcAddress = String(wallet.address || accounts[0]?.address || '').trim();
      const mpcStatus = this.getMpcWalletStatusText(wallet);
      const primaryAccountId = String(accounts[0]?.id || '').trim();
      const accountHtml = isMpc ? `
          <div
            class="account-item mpc-wallet-identity ${accounts[0]?.isSelected ? 'active' : ''}"
            data-wallet-id="${escapeHtml(wallet.id)}"
            ${primaryAccountId ? `data-account-id="${escapeHtml(primaryAccountId)}"` : ''}
          >
            <div class="account-avatar mpc-wallet-avatar" ${mpcAddress ? `data-address="${escapeHtml(mpcAddress)}"` : ''}>MPC</div>
            <div class="account-details">
              <div class="account-name">${escapeHtml(walletName)}</div>
              <div class="account-address" title="${escapeHtml(mpcAddress)}">${mpcAddress ? escapeHtml(shortenAddress(mpcAddress)) : escapeHtml(mpcStatus)}</div>
            </div>
            <div class="account-actions">
              ${mpcAddress ? `
              <button
                class="account-action-btn mpc-wallet-copy-address-btn"
                data-address="${escapeHtml(mpcAddress)}"
                title="复制地址"
                aria-label="复制 MPC 钱包地址"
                type="button"
              >⧉</button>
              ` : ''}
              <button
                class="account-action-btn danger mpc-wallet-delete-btn"
                data-wallet-id="${escapeHtml(wallet.id)}"
                title="删除"
                aria-label="删除 MPC 钱包"
              >
                🗑️
              </button>
            </div>
          </div>
        ` : accounts.length ? accounts.map(account => `
          <div class="account-item ${account.isSelected ? 'active' : ''}"
               data-account-id="${account.id}">
            <div class="account-avatar" data-address="${account.address}"></div>
            <div class="account-details">
              <div class="account-name">
                ${account.name}
                ${account.isSelected ? '<span class="account-badge">当前</span>' : ''}
              </div>
              <div class="account-address">${shortenAddress(account.address)}</div>
            </div>
            <div class="account-actions">
              <button class="account-action-btn account-menu-btn"
                      data-account-id="${account.id}"
                      data-menu-kind="account"
                      title="${escapeHtml(t('account.menu'))}"
                      aria-label="${escapeHtml(t('account.menu'))}"
                      aria-haspopup="menu" aria-expanded="false">
                ⋯
              </button>
            </div>
          </div>
        `).join('') : '<div class="empty-message">暂无账户</div>';

      return `
    <div class="wallet-card" data-wallet-id="${escapeHtml(wallet.id)}" ${primaryAccountId ? `data-primary-account-id="${escapeHtml(primaryAccountId)}"` : ''}>
      <div class="wallet-header" ${primaryAccountId ? `data-primary-account-id="${escapeHtml(primaryAccountId)}"` : ''}>
        <div class="wallet-icon ${isImported ? 'imported' : ''}">
          ${walletIcon}
        </div>
        <div class="wallet-info">
          <div class="wallet-name">
            ${escapeHtml(walletName)}
          </div>
          ${isMpc ? `<div class="wallet-meta">门限 ${mpcThreshold || '-'} / ${mpcParticipantCount || '-'} · ${escapeHtml(mpcStatus)}</div>` : ''}
        </div>
          <div class="wallet-header-actions">
            ${canDeriveAccounts ? `
            <button
              type="button"
              class="wallet-header-btn add-account-btn"
              data-wallet-id="${escapeHtml(wallet.id)}"
              title="添加账户"
              aria-label="添加账户"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
                <path d="M12 5v14M5 12h14"></path>
              </svg>
            </button>
            ` : ''}
            ${canDeriveAccounts ? `
            <button
              type="button"
              class="wallet-header-btn view-mnemonic-btn"
              data-wallet-id="${escapeHtml(wallet.id)}"
              title="查看助记词"
              aria-label="查看助记词"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
                <polyline points="14 2 14 8 20 8"></polyline>
                <line x1="8" y1="13" x2="16" y2="13"></line>
                <line x1="8" y1="17" x2="14" y2="17"></line>
              </svg>
            </button>
            ` : ''}
            ${canExportWallet ? `
            <button
              type="button"
              class="wallet-header-btn export-wallet-btn"
              data-wallet-id="${escapeHtml(wallet.id)}"
              title="${exportLabel}"
              aria-label="${exportLabel}"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M12 14V3m-4 4 4-4 4 4M5 13v6h14v-6"></path>
              </svg>
            </button>
            ` : ''}
            ${isMpc ? `
            <button
              type="button"
              class="wallet-header-btn mpc-wallet-sign-requests-btn"
              data-wallet-id="${escapeHtml(wallet.id)}"
              title="MPC 请求"
              aria-label="MPC 请求"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect x="8" y="2" width="8" height="4" rx="1"></rect>
                <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path>
                <path d="M9 12h6"></path>
                <path d="M9 16h6"></path>
              </svg>
            </button>
            ` : ''}
          </div>
      </div>
      <div class="account-list">
        ${accountHtml}
        ${isMpc ? `
          <div class="mpc-wallet-actions">
            <button class="mpc-wallet-action-btn mpc-participant-change-btn" data-action="add">增加参与方</button>
            <button class="mpc-wallet-action-btn mpc-participant-change-btn" data-action="remove">移除参与方</button>
          </div>
        ` : ''}
      </div>
    </div>
  `;
    }).join('');
    container.innerHTML = `${inviteErrorHtml}${inviteCards}${walletCards}`;

    this.renderAccountAvatars(container);
    this.bindWalletListEvents(onAccountDetails, onAccountDelete, onAddAccount, onViewMnemonic, onViewPrivateKey, onExportWallet);
    this.bindMpcInviteRetry();
  }

  renderMpcInviteLoadError() {
    if (!this.mpcInviteLoadError) return '';
    return `
      <div class="mpc-invite-load-error" role="alert">
        <div class="mpc-invite-load-error-copy">
          <strong>MPC 邀请未加载</strong>
          <span>${escapeHtml(this.mpcInviteLoadError)}</span>
        </div>
        <button type="button" class="mpc-invite-retry-btn" data-mpc-invite-retry>重试</button>
      </div>
    `;
  }

  bindMpcInviteRetry() {
    const container = document.getElementById('walletList');
    if (!container) return;
    container.querySelectorAll('.mpc-invite-retry-btn').forEach(button => {
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        void this.loadWalletList();
      });
    });
  }

  renderPendingMpcInviteCard(invite) {
    const payload = invite?.payload || {};
    const notificationUid = invite?.notificationUid || invite?.uid || '';
    const walletName = this.getMpcInviteWalletName(invite);
    const walletId = payload.walletId || '';
    const sessionId = payload.sessionId || invite?.subjectId || '';
    const threshold = payload.threshold || '-';
    const participantCount = Array.isArray(payload.participants) ? payload.participants.length : '-';
    const inviter = payload.inviter || invite?.actor || '';
    return `
    <div class="wallet-card mpc-invite-wallet-card" data-mpc-invite-card="${escapeHtml(notificationUid)}">
      <div class="wallet-header">
        <div class="wallet-icon">🧩</div>
        <div class="wallet-info">
          <div class="wallet-name">MPC 钱包</div>
          <div class="wallet-meta">门限 ${escapeHtml(threshold)} / ${escapeHtml(participantCount)} · 待接受邀请</div>
        </div>
        <div class="wallet-header-actions">
          <button
            class="wallet-header-btn mpc-invite-detail-btn"
            data-notification-uid="${escapeHtml(notificationUid)}"
            title="查看 MPC 钱包详情"
            aria-label="查看 MPC 钱包详情"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <circle cx="12" cy="12" r="10"></circle>
              <path d="M12 16v-4"></path>
              <path d="M12 8h.01"></path>
            </svg>
          </button>
        </div>
      </div>
      <div class="account-list">
        <div class="account-item mpc-wallet-identity mpc-invite-wallet-identity">
          <div class="account-avatar mpc-wallet-avatar">MPC</div>
          <div class="account-details">
            <div class="account-name">${escapeHtml(walletName)}</div>
            <div class="account-address">待接受邀请${inviter ? ` · 邀请人 ${escapeHtml(this.shortenText(inviter))}` : ''}</div>
            <div class="account-address">会话 ${escapeHtml(this.shortenText(sessionId))}${walletId ? ` · 钱包 ${escapeHtml(this.shortenText(walletId))}` : ''}</div>
          </div>
        </div>
        <div class="mpc-wallet-actions">
          <button
            class="mpc-wallet-action-btn mpc-invite-dismiss-btn"
            data-mpc-invite-dismiss="${escapeHtml(notificationUid)}"
            type="button"
          >拒绝邀请</button>
          <button
            class="mpc-wallet-action-btn mpc-invite-accept-btn primary"
            data-mpc-invite-accept="${escapeHtml(notificationUid)}"
            type="button"
          >接受邀请</button>
        </div>
      </div>
    </div>
  `;
  }

  getMpcInviteWalletName(invite) {
    const payload = invite?.payload || {};
    const invalidNames = new Set(['MPC 钱包创建邀请', 'MPC 钱包邀请']);
    const name = String(payload.name || invite?.session?.name || '').trim();
    return name && !invalidNames.has(name) ? name : '名称缺失';
  }

  getMpcWalletStatusText(wallet) {
    const status = String(wallet?.status || '').trim();
    const statusLabels = {
      pending_invite: '待接受邀请',
      keygen_pending: '等待密钥生成',
      keygen_ready: '等待密钥生成',
      keygen_running: '密钥生成中',
      keygen_interrupted: '创建中断',
      keygen_completed: '创建中',
      active: '已完成',
      failed: '密钥生成失败',
    };
    const auxInfoStatus = String(wallet?.auxInfoStatus || '').trim();
    const signingReason = String(wallet?.signingUnavailableReason || '').trim();
    if (wallet?.address && String(wallet?.signingStatus || '').trim() === 'available') return '已完成';
    if (
      wallet?.address
      && (
        auxInfoStatus === 'failed'
        || signingReason.startsWith('MPC_AUX_INFO_')
        || signingReason === 'MPC_CGGMP24_AUX_INFO_BROWSER_BLOCKING'
      )
    ) {
      return '创建失败，可继续创建';
    }
    if (wallet?.address) {
      if (auxInfoStatus === 'running') return '创建中（等待其他参与方）';
      if (!auxInfoStatus && String(wallet?.signingStatus || '').trim() !== 'available') return '创建中';
      return '创建中';
    }
    return statusLabels[status] || '地址生成中';
  }

  openMpcInviteDetail(notificationUid) {
    const invite = this.pendingMpcInvites.find((item) =>
      String(item?.notificationUid || item?.uid || '') === String(notificationUid || '')
    );
    if (!invite) return;
    const payload = invite.payload || {};
    const participants = Array.isArray(payload.participants) ? payload.participants : [];
    const wallet = {
      id: payload.walletId || invite.subjectId || notificationUid,
      name: this.getMpcInviteWalletName(invite),
      type: 'mpc',
      status: 'pending_invite',
      address: payload.address || '',
      threshold: payload.threshold || '',
      participants,
    };
    const sessionId = payload.sessionId || invite.subjectId || '';
    const sessions = sessionId ? [{
      id: sessionId,
      type: 'keygen',
      status: invite.session?.status || 'pending_invite',
      round: Number.isFinite(invite.session?.round) ? invite.session.round : 0,
      createdAt: invite.createdAt || invite.session?.createdAt || ''
    }] : [];
    this.activeMpcWalletId = '';
    this.activeMpcInviteId = notificationUid;
    this.renderMpcWalletDetail(wallet, sessions);
    showPage('mpcWalletDetailPage');
  }

  shortenText(value, head = 8, tail = 6) {
    const text = String(value || '').trim();
    if (text.length <= head + tail + 3) return text;
    return `${text.slice(0, head)}...${text.slice(-tail)}`;
  }

  async openMpcWalletDetail(walletId) {
    let wallet = this.mpcWalletsById.get(walletId);
    if (!wallet && typeof this.wallet.getMpcSessions === 'function') {
      try {
        const result = await this.wallet.getMpcSessions(walletId, { localOnly: true });
        if (result?.wallet?.id) {
          wallet = result.wallet;
          this.mpcWalletsById.set(wallet.id, wallet);
        }
      } catch (error) {
        console.warn('[AccountListController] 加载 MPC 钱包详情失败:', error);
      }
    }
    if (!wallet) return;
    this.activeMpcWalletId = walletId;
    this.renderMpcWalletDetail(wallet, []);
    showPage('mpcWalletDetailPage');
    await this.refreshMpcWalletDetail({ localOnly: true, silent: true });
  }

  closeMpcWalletDetail() {
    this.activeMpcWalletId = '';
    this.activeMpcInviteId = '';
    showPage('accountsPage');
  }

  isMpcWalletCreated(wallet) {
    return String(wallet?.status || '').trim() === 'active' || Boolean(String(wallet?.address || '').trim());
  }

  async refreshMpcWalletDetail(options = {}) {
    const walletId = this.activeMpcWalletId;
    const wallet = this.mpcWalletsById.get(walletId);
    if (!wallet) return;
    const container = document.getElementById('mpcWalletDetailSessions');
    if (container && !container.innerHTML.trim()) {
      container.innerHTML = '<div class="empty-message">暂无会话</div>';
    }
    const localOnly = options?.localOnly !== false;
    let timeoutId = null;
    try {
      const request = this.wallet.getMpcSessions(walletId, { localOnly });
      const result = localOnly
        ? await request
        : await Promise.race([
          request,
          new Promise((_, reject) => {
            timeoutId = setTimeout(() => reject(new Error('加载超时')), 8000);
          })
        ]);
      if (walletId !== this.activeMpcWalletId) return;
      if (!result?.success) throw new Error(result?.error || '加载失败');
      const freshWallet = result.wallet && typeof result.wallet === 'object' ? result.wallet : wallet;
      if (freshWallet?.id) {
        this.mpcWalletsById.set(freshWallet.id, freshWallet);
      }
      this.renderMpcWalletDetail(freshWallet, Array.isArray(result.sessions) ? result.sessions : []);
    } catch (error) {
      if (container && !options?.preserveOnError) {
        container.innerHTML = '<div class="empty-message">会话加载失败</div>';
      }
      if (!options?.silent) {
        showError('MPC 会话加载失败: ' + (error?.message || '未知错误'));
      }
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }

  renderMpcWalletDetail(wallet, sessions = []) {
    const setText = (id, value) => {
      const element = document.getElementById(id);
      if (element) element.textContent = value;
    };
    const participants = Array.isArray(wallet?.participants) ? wallet.participants : [];
    setText('mpcWalletDetailName', wallet?.name || 'MPC 钱包');
    const detailStatus = this.getMpcWalletStatusText(wallet);
    setText('mpcWalletDetailStatus', detailStatus);
    const walletAddress = String(wallet?.address || '').trim();
    setText('mpcWalletDetailAddress', walletAddress || '尚未生成');
    const copyAddressBtn = document.getElementById('mpcWalletDetailCopyAddressBtn');
    if (copyAddressBtn) {
      copyAddressBtn.dataset.address = walletAddress;
      copyAddressBtn.classList.toggle('hidden', !walletAddress);
    }
    setText('mpcWalletDetailThreshold', `${wallet?.threshold || '-'} / ${participants.length || '-'}`);
    const participantsElement = document.getElementById('mpcWalletDetailParticipants');
    if (participantsElement) {
      participantsElement.innerHTML = participants.length
        ? `<div class="mpc-participants-list">${participants.map((participant, index) => `
          <div class="mpc-participant-item">
            <span class="mpc-participant-index">${index + 1}</span>
            <span class="mpc-participant-address">${escapeHtml(participant)}</span>
          </div>
        `).join('')}</div>`
        : '-';
    }
    const cancelBtn = document.getElementById('cancelMpcWalletCreationBtn');
    if (cancelBtn) {
      const canCancel = !this.isMpcWalletCreated(wallet);
      cancelBtn.classList.toggle('hidden', !canCancel);
    }

    const container = document.getElementById('mpcWalletDetailSessions');
    if (!container) return;
    if (!sessions.length) {
      container.innerHTML = '<div class="empty-message">暂无会话</div>';
      return;
    }
    const typeLabels = { keygen: '创建 MPC 钱包', sign: '签名', refresh: '密钥刷新' };
    container.innerHTML = [...sessions]
      .sort((a, b) => (b?.createdAt || 0) - (a?.createdAt || 0))
      .map(session => `
        <div class="sync-activity-item">
          <div class="sync-activity-main">
            <div class="sync-activity-message mono">${escapeHtml(session?.id || '-')}</div>
            <div class="sync-activity-meta">
              <span class="sync-activity-tag">${escapeHtml(typeLabels[session?.type] || session?.type || '-')}</span>
              <span class="sync-activity-tag">${escapeHtml(this.formatMpcSignRequestStatus(this.buildMpcRequestFromSession(session, wallet.id)))}</span>
              <span class="sync-activity-tag">轮次 ${Number.isFinite(session?.round) ? session.round : '-'}</span>
            </div>
          </div>
        </div>
      `).join('');
  }

  async openMpcWalletSignRequestsPage() {
    if (!this.activeMpcWalletId) return;
    showPage('mpcWalletSignRequestsPage');
    await this.loadMpcWalletSignRequests();
  }

  async openMpcWalletCreationTimeline(walletId, sessionId) {
    if (!walletId || !sessionId) return;
    this.activeMpcWalletId = walletId;
    showPage('mpcWalletSignRequestsPage');
    await this.loadMpcWalletSignRequests({ localOnly: true });
    if (this.activeMpcWalletId === walletId) this.openMpcWalletSignRequestDetail(`session:${sessionId}`);
  }

  async loadMpcWalletSignRequests(options = {}) {
    const walletId = String(this.activeMpcWalletId || '').trim();
    const loadId = ++this.mpcRequestLoadId;
    const isCurrent = () => loadId === this.mpcRequestLoadId && walletId === this.activeMpcWalletId;
    if (!walletId || this.mpcRequestWalletId !== walletId) {
      this.mpcRequestWalletId = walletId;
      this.mpcSignRequests = [];
      this.activeMpcSignRequestId = '';
      this.activeMpcWallet = this.mpcWalletsById.get(walletId) || null;
    }
    if (!walletId) {
      this.renderMpcWalletSignRequestsList();
      return [];
    }

    const requests = new Map();
    let sessions = [];
    let remoteSessionsLoaded = false;
    let auditLogs = [];
    let refreshFailed = false;
    const deadline = Date.now() + TIMEOUTS.MPC_HISTORY;
    const render = (message = '') => {
      if (!refreshFailed || requests.size || sessions.length) {
        this.updateMpcRequestHistory(walletId, [...requests.values()], sessions, auditLogs);
      }
      this.renderMpcWalletSignRequestsList(message);
    };
    const read = async (load) => {
      const { success, result, error } = await withTimeoutResult(Promise.resolve().then(load), Math.max(0, deadline - Date.now()));
      if (!isCurrent()) return null;
      if (!success || !result || result.success === false) {
        refreshFailed = true;
        console.warn('[AccountListController] 加载 MPC 请求失败:', error?.message || result?.error);
        return null;
      }
      return result;
    };

    // Each source can populate the page independently, even if another never replies.
    const loadSigns = async (localOnly) => {
      if (!this.wallet.listMpcSignRequests) return;
      const pageSize = 100;
      for (let page = 1; ; page += 1) {
        const result = await read(() => this.wallet.listMpcSignRequests(
          localOnly ? { walletId, localOnly: true } : { walletId, page, pageSize }
        ));
        if (!result) return;
        const batch = Array.isArray(result.items) ? result.items : [];
        for (const item of batch) {
          if (!item?.id || (item.walletId && item.walletId !== walletId)) continue;
          if (!localOnly || !requests.has(item.id)) requests.set(item.id, item);
        }
        if (requests.size) render();
        const total = Number(result.page?.total);
        if (localOnly || !batch.length || !Number.isFinite(total) || page * pageSize >= total) return;
        if (Date.now() >= deadline) {
          refreshFailed = true;
          return;
        }
      }
    };
    const loadSessions = async (localOnly) => {
      if (!this.wallet.getMpcSessions) return;
      const result = await read(() => this.wallet.getMpcSessions(walletId, { localOnly }));
      if (!result || (localOnly && remoteSessionsLoaded)) return;
      if (result.refreshFailed) refreshFailed = true;
      if (!localOnly) remoteSessionsLoaded = true;
      sessions = Array.isArray(result.sessions)
        ? result.sessions.filter(session => session?.id && (!session.walletId || session.walletId === walletId))
        : [];
      if (result.wallet?.id === walletId) {
        this.mpcWalletsById.set(walletId, result.wallet);
        this.activeMpcWallet = result.wallet;
      }
      if (sessions.length || requests.size) render();
    };
    const loadAudit = async () => {
      if (!this.wallet.getMpcAuditLogs) return;
      const result = await read(() => this.wallet.getMpcAuditLogs());
      if (!result) return;
      auditLogs = Array.isArray(result.logs) ? result.logs.filter(Boolean) : [];
      if (sessions.length || requests.size) render();
    };

    if (!this.mpcSignRequests.length) this.renderMpcWalletSignRequestsList('正在加载 MPC 请求...');
    const tasks = [loadSigns(true), loadSessions(true), loadAudit()];
    if (!options.localOnly) tasks.push(loadSigns(false), loadSessions(false));
    await Promise.all(tasks);
    if (!isCurrent()) return [];
    render(refreshFailed ? '未能刷新全部 MPC 记录，请点击右上角重试' : '');
    if (options.showToast && !refreshFailed) showSuccess('MPC 请求已刷新');
    return this.mpcSignRequests;
  }

  updateMpcRequestHistory(walletId, signItems, sessions, auditLogs) {
    const signSessionIds = new Set(signItems.map(item => String(item?.sessionId || '').trim()).filter(Boolean));
    const sessionRequests = sessions
      .filter(session => {
        const type = String(session?.type || '').trim().toLowerCase();
        const sessionId = String(session?.id || '').trim();
        return !(type === 'sign' && signSessionIds.has(sessionId));
      })
      .map(session => ({
        ...this.buildMpcRequestFromSession(session, walletId),
        timelineEvents: this.getMpcSessionAuditEvents(auditLogs, session)
      }));

    const signRequestsWithTimeline = signItems.map(request => {
      const timelineEvents = auditLogs.filter(event => event.sessionId === request.sessionId
        && Boolean(request.id) && event.metadata?.requestId === request.id);
      // The coordinator keeps the request pending while the parties exchange rounds.
      const round = timelineEvents.reduce((latest, event) => (
        event.metadata?.protocol === 'sign' && Number.isInteger(event.metadata.round)
          ? Math.max(latest, event.metadata.round) : latest
      ), Number(request.round) || 0);
      return { ...request, round, status: request.status === 'pending' && round > 0 ? 'rounds' : request.status, timelineEvents };
    });

    this.mpcSignRequests = [...signRequestsWithTimeline, ...sessionRequests];
    const active = this.mpcSignRequests.find(item => item.id === this.activeMpcSignRequestId);
    if (active) this.renderMpcWalletSignRequestDetail(active);
  }

  buildMpcRequestFromSession(session = {}, walletId = '') {
    const sessionId = String(session?.id || '').trim();
    const request = {
      id: `session:${sessionId}`,
      requestKind: 'session',
      sessionId,
      walletId: String(session?.walletId || walletId || '').trim(),
      type: String(session?.type || 'keygen').trim().toLowerCase(),
      name: String(session?.name || '').trim(),
      status: String(session?.status || 'created').trim().toLowerCase(),
      round: Number.isFinite(session?.round) ? session.round : 0,
      threshold: session?.threshold,
      participants: Array.isArray(session?.participants) ? session.participants : [],
      createdAt: session?.createdAt || '',
      updatedAt: session?.updatedAt || '',
      expiresAt: session?.expiresAt || '',
      error: String(session?.error || session?.reason || session?.failureReason || '').trim()
    };
    if (request.type !== 'keygen') return request;
    const wallet = this.mpcWalletsById.get(request.walletId) || {};
    const hasAddress = Boolean(wallet.address || session.address || session.result?.address);
    const keygenDone = hasAddress || ['completed', 'keygen_completed', 'active'].includes(request.status);
    request.keygenCompleted = keygenDone;
    request.auxInfoStatus = wallet.auxInfoStatus || session.auxInfoStatus || '';
    request.generation = Math.max(Number(wallet.auxInfoGeneration) || 0, Number(session.auxInfoGeneration) || 0);
    const ready = hasAddress && (wallet.signingStatus === 'available'
      || (!wallet.id && session.result?.signingStatus === 'available'));
    if (ready) {
      request.status = 'completed';
      request.completedAt = session.auxInfoCompletedAt || wallet.auxInfoCompletedAt || wallet.updatedAt || session.updatedAt || '';
    } else if (keygenDone && !['cancelled', 'canceled', 'rejected', 'expired', 'interrupted', 'keygen_interrupted'].includes(request.status)) {
      request.error = wallet.signingUnavailableReason || session.result?.signingUnavailableReason || request.error;
      const failed = request.auxInfoStatus === 'failed'
        || String(request.error).startsWith('MPC_AUX_INFO_')
        || request.error === 'MPC_CGGMP24_AUX_INFO_BROWSER_BLOCKING';
      request.status = failed ? 'creation_failed' : 'creation_finalizing';
      request.updatedAt = Math.max(this.parseMpcTimestamp(wallet.updatedAt), this.parseMpcTimestamp(session.updatedAt)) || request.updatedAt;
    }
    return request;
  }

  formatMpcSignRequestType(request = {}) {
    const rawType = String(
      request.payloadType || request.operation || request.action || request.type || ''
    ).trim().toLowerCase().replace(/[\s-]+/g, '_');
    const labels = {
      transaction: '交易签名',
      typed_data: '结构化数据签名',
      message: '消息签名',
      sign: '签名',
      keygen: '创建 MPC 钱包',
      create: '创建 MPC 钱包',
      create_wallet: '创建 MPC 钱包',
      refresh: '密钥刷新',
      key_refresh: '密钥刷新',
      add_participant: '增加参与方',
      participant_add: '增加参与方',
      addparticipant: '增加参与方',
      remove_participant: '移除参与方',
      participant_remove: '移除参与方',
      removeparticipant: '移除参与方',
      verify: '钱包验证',
      verification: '钱包验证',
      identity_verify: '钱包验证',
      recover: '恢复钱包',
      recovery: '恢复钱包'
    };
    return labels[rawType] || (rawType ? rawType.replace(/_/g, ' ') : 'MPC 请求');
  }

  formatMpcSignRequestStatus(request = {}) {
    const status = String(request.status || '').trim().toLowerCase();
    const labels = {
      creation_finalizing: '创建中',
      creation_failed: '创建失败',
      created: '等待参与方加入',
      ready: '等待开始',
      pending: '等待参与方',
      pending_invite: '待接受邀请',
      approved: '已批准',
      rounds: '签名进行中',
      running: '进行中',
      active: '进行中',
      keygen_pending: '等待参与方加入',
      keygen_ready: '等待密钥生成',
      keygen_running: '密钥生成中',
      keygen_completed: '密钥已生成',
      keygen_interrupted: '已中断',
      completed: '已完成',
      cancelled: '已取消',
      interrupted: '已中断',
      failed: '失败',
      rejected: '已拒绝',
      expired: '已过期'
    };
    return labels[status] || status || '未知';
  }

  parseMpcSignRequestApprovals(request = {}) {
    const raw = request?.approvals;
    if (Array.isArray(raw)) return raw.map(item => String(item || '').trim()).filter(Boolean);
    if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed.map(item => String(item || '').trim()).filter(Boolean);
      } catch { /* legacy plain string is not a list */ }
    }
    return [];
  }

  formatMpcSignRequestTime(value) {
    const timestamp = this.parseMpcTimestamp(value);
    return Number.isFinite(timestamp) && timestamp > 0 ? formatLocaleDateTime(timestamp) : '-';
  }

  parseMpcTimestamp(value) {
    if (value === null || value === undefined || value === '') return 0;
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric > 0 ? numeric : 0;
    const parsed = Date.parse(String(value));
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  getMpcSessionAuditEvents(auditLogs = [], session = {}) {
    const sessionId = String(session?.id || '').trim();
    return auditLogs.filter(event => (
      event.sessionId === sessionId
      && !event.action?.includes('sign-request') && !event.action?.startsWith('wire-sign-')
      && event.metadata?.protocol !== 'sign'
      && (!event.metadata?.requestId || event.action?.startsWith('wire-aux-info-'))
    ));
  }

  getMpcRequestParticipants(request = {}) {
    const wallet = this.mpcWalletsById.get(request?.walletId || this.activeMpcWalletId)
      || this.activeMpcWallet
      || {};
    const source = Array.isArray(request?.participants) && request.participants.length
      ? request.participants
      : (Array.isArray(wallet?.participants) ? wallet.participants : []);
    return source.map(item => String(item || '').trim()).filter(Boolean);
  }

  buildMpcRequestNarrative(request = {}) {
    const status = String(request.status || '').trim().toLowerCase();
    const reason = String(request.error || request.reason || '').trim();
    const round = Number(request.round);
    const approvals = this.parseMpcSignRequestApprovals(request);
    const participants = this.getMpcRequestParticipants(request);
    const wallet = this.mpcWalletsById.get(request?.walletId || this.activeMpcWalletId)
      || this.activeMpcWallet
      || {};
    const threshold = Number(request.threshold ?? wallet.threshold);

    if (status === 'creation_failed') {
      return `钱包创建未完成，安全配置失败。${reason ? formatMpcCreationError(reason) + '。' : ''}请保持参与方钱包打开并解锁后继续创建，已有密钥材料会保留。`;
    }
    if (status === 'creation_finalizing') {
      return '密钥已生成，正在完成钱包安全配置。请保持参与方钱包打开并解锁，完成后即可签名。';
    }
    if (['failed', 'rejected', 'expired', 'cancelled', 'interrupted', 'keygen_interrupted'].includes(status)) {
      const base = `${this.formatMpcSignRequestStatus(request)}${reason ? `：${reason}` : ''}`;
      return `${base}。可稍后重试，已有的本地密钥材料不会被自动删除。`;
    }
    if (['completed', 'keygen_completed'].includes(status)) {
      return request.type === 'keygen' ? '钱包创建完成，可以签名。' : '请求已完成。';
    }
    if (status === 'rounds') {
      if (Number.isFinite(round) && round > 0) {
        return `多方签名正在进行，当前第 ${round} 轮。参与方上线后会继续推进。`;
      }
      return '多方签名正在进行。参与方上线后会继续推进。';
    }
    if (status === 'keygen_running' || status === 'running') {
      if (Number.isFinite(round) && round > 0) {
        return `${this.formatMpcSignRequestType(request)}正在进行，当前第 ${round} 轮。参与方上线后会继续推进。`;
      }
      return `${this.formatMpcSignRequestType(request)}正在进行。参与方上线后会继续推进。`;
    }
    if (status === 'approved') {
      return '参与方已批准，正在进入签名轮次。';
    }
    if (status === 'pending') {
      const approved = new Set(approvals.map(item => item.toLowerCase()));
      const missing = participants.filter(item => !approved.has(item.toLowerCase()));
      const required = Number.isFinite(threshold) && threshold > 0 ? threshold : participants.length;
      if (participants.length) {
        const progress = Number.isFinite(required) && required > 0
          ? `已收到 ${approvals.length} / ${required} 个参与方批准`
          : `已收到 ${approvals.length} 个参与方批准`;
        const waiting = approvals.length < required && missing.length
          ? `，等待 ${missing.map(item => this.shortenText(item, 8, 6)).join('、')}`
          : '，等待进入签名轮次';
        return `${progress}${waiting}。参与方稍后上线也可以继续。`;
      }
      return '等待其他参与方处理。参与方稍后上线也可以继续。';
    }
    if (['created', 'ready', 'keygen_pending', 'keygen_ready', 'pending_invite'].includes(status)) {
      return '等待其他参与方加入。参与方稍后上线也可以继续。';
    }
    return reason || '请求等待推进。参与方稍后上线也可以继续。';
  }

  buildMpcRequestTimeline(request = {}) {
    const status = String(request.status || '').trim().toLowerCase();
    const kind = String(request.requestKind || '').trim();
    const approvals = this.parseMpcSignRequestApprovals(request);
    const round = Number.isFinite(Number(request.round)) ? Number(request.round) : 0;
    const participants = this.getMpcRequestParticipants(request);
    const items = [];
    const timelineEvents = Array.isArray(request?.timelineEvents)
      ? request.timelineEvents
        .filter(event => String(event?.message || event?.action || '').trim())
        .sort((a, b) => this.parseMpcTimestamp(a?.time) - this.parseMpcTimestamp(b?.time))
      : [];

    if (timelineEvents.length) {
      for (const event of timelineEvents) {
        const level = String(event?.level || '').trim().toLowerCase();
        const action = String(event?.action || '').trim();
        items.push({
          title: this.formatMpcTimelineEventTitle(action, event?.metadata),
          detail: action === 'wire-aux-info-started'
            ? `参与方正在共同完成钱包安全配置${event.metadata?.generation ? `，第 ${event.metadata.generation} 次尝试` : ''}。`
            : (action === 'wire-aux-info-completed' ? '钱包安全配置已完成。' : String(event?.message || action).trim()),
          time: this.formatMpcSignRequestTime(event?.time),
          state: level === 'error' || level === 'warn' ? 'danger' : 'done'
        });
      }
      if (request.type === 'keygen') return this.appendMpcCreationTimeline(items, request);
      if (!['completed', 'keygen_completed', 'failed', 'rejected', 'expired', 'cancelled', 'interrupted', 'keygen_interrupted'].includes(status)) {
        items.push({
          title: '当前状态',
          detail: this.buildMpcRequestNarrative(request),
          time: '',
          state: 'active'
        });
      } else if (!timelineEvents.some(event => event.metadata?.status === status
          || (status === 'completed' && ['wire-sign-completed', 'event-sign-request-completed'].includes(event.action)))) {
        items.push({
          title: this.formatMpcSignRequestStatus(request),
          detail: this.buildMpcRequestNarrative(request),
          time: this.formatMpcSignRequestTime(request.completedAt || request.updatedAt),
          state: ['completed', 'keygen_completed'].includes(status) ? 'done' : 'danger'
        });
      }
      return items;
    }

    items.push({
      title: '请求已创建',
      detail: request?.initiator
        ? `发起方 ${this.shortenText(request.initiator, 8, 6)}`
        : (kind === 'session' ? '本地发起了该操作' : '等待其他参与方确认'),
      time: this.formatMpcSignRequestTime(request?.createdAt),
      state: 'done'
    });

    if (kind === 'session') {
      if (participants.length) {
        items.push({
          title: '参与方已登记',
          detail: participants.map(item => this.shortenText(item, 8, 6)).join('、'),
          time: this.formatMpcSignRequestTime(request?.updatedAt || request?.createdAt),
          state: 'done'
        });
      }
      if (round > 0) {
        items.push({
          title: `已推进到第 ${round} 轮`,
          detail: '参与方上线后可继续推进后续轮次。',
          time: this.formatMpcSignRequestTime(request?.updatedAt),
          state: ['completed', 'keygen_completed', 'failed', 'cancelled', 'interrupted', 'keygen_interrupted'].includes(status) ? 'done' : 'active'
        });
      }
    } else {
      if (approvals.length) {
        items.push({
          title: `已收集 ${approvals.length} 个参与方批准`,
          detail: approvals.map(item => this.shortenText(item, 8, 6)).join('、'),
          time: this.formatMpcSignRequestTime(request?.updatedAt || request?.createdAt),
          state: 'done'
        });
      }
      if (round > 0) {
        items.push({
          title: `已进入第 ${round} 轮签名`,
          detail: '等待各参与方完成当前轮次。',
          time: this.formatMpcSignRequestTime(request?.updatedAt),
          state: status === 'rounds' ? 'active' : 'done'
        });
      }
    }

    if (request.type === 'keygen') return this.appendMpcCreationTimeline(items, request);

    if (['failed', 'rejected', 'expired', 'cancelled', 'interrupted', 'keygen_interrupted'].includes(status)) {
      items.push({
        title: this.formatMpcSignRequestStatus(request),
        detail: String(request?.error || request?.reason || '请求未完成').trim(),
        time: this.formatMpcSignRequestTime(request?.completedAt || request?.updatedAt),
        state: 'danger'
      });
    } else if (['completed', 'keygen_completed'].includes(status)) {
      items.push({
        title: '请求已完成',
        detail: kind === 'session' ? 'MPC 协议已结束。' : '签名结果已生成。',
        time: this.formatMpcSignRequestTime(request?.completedAt || request?.updatedAt),
        state: 'done'
      });
    } else {
      items.push({
        title: '等待参与方处理',
        detail: this.buildMpcRequestNarrative(request),
        time: '',
        state: 'active'
      });
    }
    return items;
  }

  appendMpcCreationTimeline(items, request) {
    const status = String(request.status || '');
    const ready = status === 'completed';
    const failed = ['creation_failed', 'failed', 'keygen_interrupted', 'cancelled', 'canceled', 'interrupted', 'expired', 'rejected'].includes(status);
    items.push({
      title: '生成钱包密钥',
      detail: request.keygenCompleted
        ? (ready ? '钱包密钥已生成。' : '钱包密钥已生成，继续完成安全配置。')
        : '等待参与方共同完成密钥生成。',
      time: '',
      state: request.keygenCompleted ? 'done' : (failed ? 'danger' : 'active')
    });
    items.push({
      title: '完成钱包安全配置',
      detail: ready ? '安全配置已完成。' : (request.keygenCompleted ? this.buildMpcRequestNarrative(request) : '密钥生成后自动继续。'),
      time: '',
      state: ready ? 'done' : (failed ? 'danger' : (request.keygenCompleted ? 'active' : 'pending'))
    });
    items.push({
      title: ready ? '钱包创建完成' : (failed ? '钱包创建未完成' : '等待创建完成'),
      detail: ready ? '钱包已就绪，可以发起签名。' : '全部创建步骤完成后即可签名。',
      time: ready ? this.formatMpcSignRequestTime(request.completedAt) : '',
      state: ready ? 'done' : (failed ? 'danger' : 'pending')
    });
    return items;
  }

  formatMpcTimelineEventTitle(action = '', metadata = {}) {
    const normalized = String(action || '').trim().toLowerCase();
    if (normalized.startsWith('event-')) {
      const eventType = String(metadata?.eventType || normalized.slice(6)).trim();
      if (eventType === 'message' && metadata.protocol === 'sign') {
        return metadata.round > 0 ? `已进入第 ${metadata.round} 轮签名` : '多方签名进行中';
      }
      const eventLabels = {
        'sign-request': '收到签名请求',
        'sign-request-completed': '签名请求已完成',
        'session-update': '会话状态更新',
        'participant-joined': '参与方已加入'
      };
      return eventLabels[eventType] || eventType || '协调器事件';
    }
    const labels = {
      'session-created': '请求已创建',
      'keygen-started': '密钥生成已启动',
      'wire-keygen-started': '密钥生成已启动',
      'wire-keygen-completed': '密钥生成已完成',
      'wire-aux-info-started': '开始完成钱包安全配置',
      'wire-aux-info-timeout': '钱包安全配置等待超时',
      'wire-aux-info-retry-exhausted': '自动重试已耗尽',
      'wire-sign-completed': '签名请求已完成',
      'wire-aux-info-completed': '钱包安全配置已完成',
      'wallet-creation-continue-requested': '请求继续创建钱包',
      'wallet-creation-continue-failed': '继续创建失败',
      'wire-pump-stopped': '协议推进已停止'
    };
    return labels[normalized] || (action ? String(action).replace(/[-_]/g, ' ') : 'MPC 状态更新');
  }

  renderMpcWalletSignRequestsList(message = '') {
    const container = document.getElementById('mpcWalletSignRequestsList');
    if (!container) return;
    const requests = Array.isArray(this.mpcSignRequests) ? [...this.mpcSignRequests] : [];
    const notice = message ? `<div class="settings-card-description" role="status">${escapeHtml(message)}</div>` : '';
    if (!requests.length) {
      container.innerHTML = notice || '<div class="empty-message">暂无 MPC 请求</div>';
      return;
    }
    requests.sort((a, b) => this.parseMpcTimestamp(b?.updatedAt || b?.createdAt) - this.parseMpcTimestamp(a?.updatedAt || a?.createdAt));
    container.innerHTML = notice + requests.map((request) => {
      const status = String(request?.status || '').trim().toLowerCase();
      const statusClass = ['completed', 'active', 'keygen_completed'].includes(status)
        ? 'success'
        : (['creation_failed', 'failed', 'rejected', 'expired', 'cancelled', 'interrupted', 'keygen_interrupted'].includes(status) ? 'danger' : 'warning');
      const createdAt = this.formatMpcSignRequestTime(request?.createdAt);
      const hash = String(request?.payloadHash || '').trim();
      return `
        <button type="button" class="mpc-sign-request-item" data-mpc-sign-request-id="${escapeHtml(request?.id || '')}">
          <div class="mpc-sign-request-main">
            <div class="mpc-sign-request-title">${escapeHtml(this.formatMpcSignRequestType(request))}</div>
            <div class="mpc-sign-request-meta">
              <span>${escapeHtml(createdAt)}</span>
              ${hash ? `<span class="mono">${escapeHtml(this.shortenText(hash, 10, 8))}</span>` : ''}
              ${request?.sessionId ? `<span class="mono">${escapeHtml(this.shortenText(request.sessionId, 8, 6))}</span>` : ''}
            </div>
            <div class="mpc-sign-request-hint">${escapeHtml(this.buildMpcRequestNarrative(request))}</div>
          </div>
          <span class="mpc-sign-request-status ${statusClass}">${escapeHtml(this.formatMpcSignRequestStatus(request))}</span>
        </button>
      `;
    }).join('');
    container.querySelectorAll('.mpc-sign-request-item').forEach(button => {
      button.addEventListener('click', () => {
        this.openMpcWalletSignRequestDetail(button.dataset.mpcSignRequestId || '');
      });
    });
  }

  openMpcWalletSignRequestDetail(requestId) {
    const id = String(requestId || '').trim();
    const request = this.mpcSignRequests.find(item => String(item?.id || '').trim() === id);
    if (!request) return;
    this.activeMpcSignRequestId = id;
    this.renderMpcWalletSignRequestDetail(request);
    showPage('mpcWalletSignRequestDetailPage');
  }

  renderMpcWalletSignRequestDetail(request = {}) {
    const setText = (id, value) => {
      const element = document.getElementById(id);
      if (element) element.textContent = value;
    };
    setText('mpcSignRequestType', this.formatMpcSignRequestType(request));
    setText('mpcSignRequestStatus', this.formatMpcSignRequestStatus(request));
    setText('mpcSignRequestRound', Number.isFinite(Number(request?.round)) && Number(request.round) > 0 ? `第 ${request.round} 轮` : '-');
    setText('mpcSignRequestId', request?.id || '-');
    setText('mpcSignRequestWalletId', request?.walletId || this.activeMpcWalletId || '-');
    setText('mpcSignRequestSessionId', request?.sessionId || '-');
    setText('mpcSignRequestPayloadHash', request?.payloadHash || '-');
    setText('mpcSignRequestChainId', request?.chainId ? String(request.chainId) : '-');
    setText('mpcSignRequestCreatedAt', this.formatMpcSignRequestTime(request?.createdAt));
    setText('mpcSignRequestCompletedAt', this.formatMpcSignRequestTime(request?.completedAt || (['completed', 'failed', 'cancelled', 'interrupted'].includes(String(request?.status || '').trim().toLowerCase()) ? request?.updatedAt : '')));
    setText('mpcSignRequestCurrentState', this.buildMpcRequestNarrative(request));

    const continueBtn = document.getElementById('continueMpcWalletCreationBtn');
    if (continueBtn) {
      continueBtn.classList.toggle('hidden', request.type !== 'keygen' || request.status !== 'creation_failed');
      continueBtn.disabled = this.mpcCreationRetries.has(request.walletId);
    }

    const timeline = document.getElementById('mpcSignRequestTimeline');
    if (!timeline) return;
    timeline.innerHTML = this.buildMpcRequestTimeline(request).map(item => `
      <div class="mpc-request-timeline-item ${item.state}">
        <span class="mpc-request-timeline-dot" aria-hidden="true"></span>
        <div class="mpc-request-timeline-content">
          <div class="mpc-request-timeline-title">${escapeHtml(item.title)}</div>
          <div class="mpc-request-timeline-detail">${escapeHtml(item.detail || '')}</div>
          ${item.time && item.time !== '-' ? `<div class="mpc-request-timeline-time">${escapeHtml(item.time)}</div>` : ''}
        </div>
      </div>
    `).join('');
  }

  async handleMpcWalletAddressCopy() {
    const wallet = this.mpcWalletsById.get(this.activeMpcWalletId);
    const address = String(wallet?.address || document.getElementById('mpcWalletDetailCopyAddressBtn')?.dataset?.address || '').trim();
    if (!address) {
      showError('暂无可复制地址');
      return;
    }
    await copyAddressToClipboard(address, createCopyToastHandler({
      onSuccess: showSuccess,
      onError: showError
    }));
  }

  async handleCancelMpcWalletCreation() {
    if (this.activeMpcInviteId) {
      await this.handleMpcInviteDismiss(this.activeMpcInviteId);
      return;
    }
    const walletId = this.activeMpcWalletId;
    const wallet = this.mpcWalletsById.get(walletId);
    if (!wallet) return;
    if (this.isMpcWalletCreated(wallet)) {
      showError('已创建成功的 MPC 钱包不能通过该入口移除');
      return;
    }
    const sessionId = String(wallet.keygenSessionId || '').trim();
    if (!sessionId) {
      showError('未找到 MPC 创建会话');
      return;
    }
    try {
      const password = await this.promptPassword?.({
        title: '取消 MPC 创建',
        confirmText: '确认取消',
        placeholder: '输入密码',
        onConfirm: async (input) => {
          if (!input || input.length < 8) {
            throw new Error('密码至少需要8位字符');
          }
        }
      });
      if (!password) return;
      showWaiting();
      const result = await this.wallet.cancelMpcSession({
        walletId,
        sessionId,
        password,
      });
      if (!result?.success) {
        throw new Error(result?.error || '取消 MPC 创建失败');
      }
      this.closeMpcWalletDetail();
      await this.loadWalletList();
      await this.onWalletUpdated?.();
      showSuccess('MPC 钱包创建已取消');
    } catch (error) {
      showError(error?.message || '取消 MPC 创建失败');
    } finally {
      hideWaiting();
    }
  }

  async handleContinueMpcWalletCreation() {
    const walletId = this.activeMpcWalletId;
    const wallet = this.mpcWalletsById.get(walletId);
    if (!wallet?.id || this.mpcCreationRetries.has(walletId)) return;
    if (typeof this.wallet.prepareMpcWalletSigning !== 'function') {
      showError('当前版本不支持继续创建，请更新钱包插件');
      return;
    }
    this.mpcCreationRetries.add(walletId);
    const button = document.getElementById('continueMpcWalletCreationBtn');
    if (button) button.disabled = true;
    let waiting = false;
    let detached = false;
    try {
      const password = await this.promptPassword?.({
        title: '继续创建 MPC 钱包',
        confirmText: '继续创建',
        placeholder: '输入钱包密码',
        onConfirm: async (value) => {
          if (!value || value.length < 8) throw new Error('密码至少需要8位字符');
        }
      });
      if (!password) return;
      showWaiting();
      waiting = true;
      const operation = Promise.resolve().then(() => this.wallet.prepareMpcWalletSigning({ walletId, password }));
      const complete = async (result) => {
        if (walletId !== this.activeMpcWalletId) return;
        await this.refreshMpcWalletDetail({ localOnly: true, silent: true, preserveOnError: true });
        if (this.mpcRequestWalletId === walletId) await this.loadMpcWalletSignRequests({ localOnly: true });
        if (walletId !== this.activeMpcWalletId) return;
        if (!result?.success || result.failed || result.action === 'failed') {
          showError(formatMpcCreationError(result?.error || result?.diagnosis?.reason || '继续创建失败'));
        } else if (result?.diagnosis?.canSign) {
          showSuccess('MPC 钱包创建完成，可以签名');
        } else if (result.started || result.resumed || result.pending) {
          showInfo('钱包创建正在继续，请在时间线查看进度，并保持参与方钱包打开且解锁', 5000);
        } else {
          showError(formatMpcCreationError(result?.diagnosis?.reason || '钱包创建尚未完成'));
        }
        await this.loadWalletList();
        await this.onWalletUpdated?.();
      };
      const outcome = await withTimeoutResult(operation, TIMEOUTS.MPC_HISTORY);
      if (outcome.success) {
        await complete(outcome.result);
      } else if (outcome.error?.message?.startsWith('Operation timed out')) {
        detached = true;
        if (walletId === this.activeMpcWalletId) showInfo('尚未收到继续创建的确认，请查看时间线。后台仍在处理', 5000);
        operation.then(complete, error => {
          if (walletId === this.activeMpcWalletId) showError(formatMpcCreationError(error?.message));
        }).catch(() => {}).finally(() => {
          this.mpcCreationRetries.delete(walletId);
          if (walletId === this.activeMpcWalletId && button) button.disabled = false;
        });
      } else {
        throw outcome.error;
      }
    } catch (error) {
      if (walletId === this.activeMpcWalletId) showError(formatMpcCreationError(error?.message || '继续创建失败'));
    } finally {
      if (waiting) hideWaiting();
      if (!detached) {
        this.mpcCreationRetries.delete(walletId);
        if (walletId === this.activeMpcWalletId && button) button.disabled = false;
      }
    }
  }

  async handleMpcInviteAccept(notificationUid) {
    const invite = this.pendingMpcInvites.find((item) =>
      String(item?.notificationUid || item?.uid || '') === String(notificationUid || '')
    );
    if (!invite) {
      showError('未找到邀请');
      return;
    }
    if (typeof this.wallet.acceptMpcInvite !== 'function') {
      showError('当前版本不支持接受 MPC 邀请');
      return;
    }
    const password = await this.promptPassword?.({
      title: '接受 MPC 邀请',
      confirmText: '接受',
      placeholder: '输入钱包密码',
      onConfirm: async (value) => {
        if (!value || value.length < 8) throw new Error('密码至少需要8位字符');
      }
    });
    if (!password) return;
    try {
      showWaiting();
      const result = await this.wallet.acceptMpcInvite({
        notificationUid: invite.notificationUid || '',
        sessionId: invite.payload?.sessionId || invite.subjectId,
        walletId: invite.payload?.walletId,
        payload: invite.payload || {},
        password
      });
      if (!result?.success) throw new Error(result?.error || '接受邀请失败');
      await this.loadWalletList();
      await this.onWalletUpdated?.();
      globalThis.window?.refreshWalletSelects?.();
      showSuccess('已接受 MPC 邀请');
    } catch (error) {
      console.error('[AccountListController] 接受 MPC 邀请失败:', error);
      showError('接受失败: ' + (error?.message || '未知错误'));
    } finally {
      hideWaiting();
    }
  }

  async handleMpcInviteDismiss(notificationUid) {
    const invite = this.pendingMpcInvites.find((item) =>
      String(item?.notificationUid || item?.uid || '') === String(notificationUid || '')
    );
    if (!invite) {
      showError('未找到邀请');
      return;
    }
    if (typeof this.wallet.dismissMpcInvite !== 'function') {
      showError('当前版本不支持拒绝 MPC 邀请');
      return;
    }
    try {
      showWaiting();
      const result = await this.wallet.dismissMpcInvite({
        notificationUid: invite.notificationUid || invite.uid || '',
        uid: invite.uid || '',
        subjectId: invite.subjectId || '',
        sessionId: invite.payload?.sessionId || invite.subjectId || '',
        walletId: invite.payload?.walletId || '',
        payload: invite.payload || {}
      });
      if (!result?.success) throw new Error(result?.error || '拒绝邀请失败');
      this.closeMpcWalletDetail();
      await this.loadWalletList();
      await this.onWalletUpdated?.();
      showSuccess('已拒绝 MPC 钱包邀请');
    } catch (error) {
      showError('拒绝失败: ' + (error?.message || '未知错误'));
    } finally {
      hideWaiting();
    }
  }

  renderAccountAvatars(container) {
    container.querySelectorAll('.account-avatar[data-address]').forEach(avatarEl => {
      const address = avatarEl.dataset.address;
      if (!address) return;
      avatarEl.innerHTML = '';
      try {
        const size = avatarEl.clientWidth || 36;
        const canvas = generateAvatar(address, size);
        avatarEl.appendChild(canvas);
      } catch (error) {
        // 如果地址不合法，保留空头像
      }
    });
  }

  /** 菜单项被点了:转给对应的回调。 */
  handleAccountMenuAction(action, id) {
    if (!action) return;
    if (action === 'view-private-key') {
      this.onViewPrivateKey?.(id);
    } else if (action === 'delete-account') {
      this.onOpenDeleteAccount?.(id);
    } else if (action === 'export-keyfile') {
      this.onExportAccountKeyfile?.(id);
    }
  }

  /**
   * 打开账户操作菜单。
   *
   * 菜单挂在 document.body 上、用 fixed 定位——钱包卡片是 `overflow: hidden`
   * (`css/accounts.css` 的 `.wallet-card`),放在卡片里会被裁掉。
   */
  openAccountMenu(trigger, items) {
    const menu = ensureAccountMenu();
    menu.textContent = '';
    for (const item of items) {
      if (!item) continue;
      if (item.divider) {
        const hr = document.createElement('div');
        hr.className = 'network-menu-divider';
        menu.appendChild(hr);
        continue;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'network-option' + (item.danger ? ' danger' : '');
      btn.textContent = item.label;
      btn.dataset.action = item.action;
      if (item.id) btn.dataset.id = item.id;
      if (item.note) {
        const note = document.createElement('div');
        note.className = 'network-option-note';
        note.textContent = item.note;
        btn.appendChild(note);
      }
      menu.appendChild(btn);
    }
    menu.classList.remove('hidden');
    // 贴着按钮的右下角;菜单在视口里放不下就翻到按钮上方
    const rect = trigger.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.round(rect.right - 180))}px`;
    const height = menu.getBoundingClientRect().height;
    const below = rect.bottom + 6;
    const above = rect.top - height - 6;
    menu.style.top = `${Math.round(below + height <= window.innerHeight ? below : Math.max(8, above))}px`;
    trigger.setAttribute('aria-expanded', 'true');
    this.openMenuTrigger = trigger;
  }

  closeAccountMenu() {
    const menu = document.getElementById('accountActionMenu');
    menu?.classList.add('hidden');
    this.openMenuTrigger?.setAttribute('aria-expanded', 'false');
    this.openMenuTrigger = null;
  }

  /** 账户菜单的项:按账户类型给。 */
  accountMenuItems(account) {
    const items = [
      { action: 'view-private-key', id: account.id, label: t('account.menu.viewPrivateKey') }
    ];
    // MPC 钱包的密钥分片不在单个账户里,导不出私钥文件
    if (account.namespace !== 'mpc') {
      items.push({ action: 'export-keyfile', id: account.id, label: t('account.menu.exportKeyfile') });
    }
    items.push({ action: 'delete-account', id: account.id, label: t('account.menu.deleteAccount'), danger: true });
    return items;
  }

  bindWalletListEvents(onAccountDetails, onAccountDelete, onAddAccount, onViewMnemonic, onViewPrivateKey, onExportWallet = this.onExportWallet) {
    const container = document.getElementById('walletList');
    if (!container) return;

    container.querySelectorAll('.account-item').forEach(item => {
      item.addEventListener('click', (e) => {
        if (e.target.closest('.account-action-btn')) return;

        if (item.classList.contains('mpc-wallet-identity')) {
          const accountId = item.dataset.accountId;
          if (accountId && onAccountDetails) {
            onAccountDetails(accountId);
            return;
          }
          void this.openMpcWalletDetail(item.dataset.walletId);
          return;
        }

        const accountId = item.dataset.accountId;
        if (onAccountDetails) {
          onAccountDetails(accountId);
        }
      });
    });

    container.querySelectorAll('.wallet-header').forEach(header => {
      if (!header.dataset?.primaryAccountId) return;
      header.addEventListener('click', (event) => {
        if (event.target.closest('button')) return;
        const accountId = header.dataset.primaryAccountId;
        if (accountId && onAccountDetails) {
          onAccountDetails(accountId);
        }
      });
    });

    // 账户行的「⋯」按钮
    container.querySelectorAll('.account-menu-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        e.preventDefault();
        if (this.openMenuTrigger === btn) {
          this.closeAccountMenu();
          return;
        }
        const accountId = btn.dataset.accountId;
        const account = this.accountsById.get(accountId);
        this.openAccountMenu(btn, this.accountMenuItems(account || { id: accountId }));
      });
    });

    container.querySelectorAll('.view-mnemonic-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const walletId = btn.dataset.walletId;
        if (onViewMnemonic) {
          onViewMnemonic(walletId);
        }
      });
    });

    container.querySelectorAll('.export-wallet-btn').forEach(btn => {
      btn.addEventListener('click', event => {
        event.stopPropagation();
        onExportWallet?.(btn.dataset.walletId);
      });
    });

    container.querySelectorAll('.mpc-wallet-sign-requests-btn').forEach(btn => {
      btn.addEventListener('click', (event) => {
        event.stopPropagation();
        this.activeMpcWalletId = btn.dataset.walletId || '';
        void this.openMpcWalletSignRequestsPage();
      });
    });

    container.querySelectorAll('.mpc-wallet-copy-address-btn').forEach(btn => {
      btn.addEventListener('click', async (event) => {
        event.stopPropagation();
        const address = String(btn.dataset.address || '').trim();
        if (!address) return;
        await copyAddressToClipboard(address, createCopyToastHandler({
          onSuccess: showSuccess,
          onError: showError
        }));
      });
    });

    container.querySelectorAll('.mpc-wallet-delete-btn').forEach(btn => {
      btn.addEventListener('click', (event) => {
        event.stopPropagation();
        void this.handleDeleteMpcWallet(btn.dataset.walletId);
      });
    });

    container.querySelectorAll('.mpc-invite-detail-btn').forEach(btn => {
      btn.addEventListener('click', (event) => {
        event.stopPropagation();
        this.openMpcInviteDetail(btn.dataset.notificationUid || '');
      });
    });

    container.querySelectorAll('.mpc-participant-change-btn').forEach(btn => {
      btn.addEventListener('click', (event) => {
        event.stopPropagation();
        showError('参与方变更需要完成密钥刷新协议，当前版本暂不可用');
      });
    });

    container.querySelectorAll('.mpc-invite-accept-btn').forEach(btn => {
      btn.addEventListener('click', (event) => {
        event.stopPropagation();
        void this.handleMpcInviteAccept(btn.dataset.mpcInviteAccept || '');
      });
    });

    container.querySelectorAll('.mpc-invite-dismiss-btn').forEach(btn => {
      btn.addEventListener('click', (event) => {
        event.stopPropagation();
        void this.handleMpcInviteDismiss(btn.dataset.mpcInviteDismiss || '');
      });
    });

    container.querySelectorAll('.add-account-btn').forEach(button => {
      button.addEventListener('click', (e) => {
        e.stopPropagation();
        const walletId = button.dataset.walletId;
        if (onAddAccount) {
          onAddAccount(walletId);
        }
      });
    });
  }

  async handleDeleteMpcWallet(walletId = this.activeMpcWalletId) {
    const normalizedWalletId = String(walletId || '').trim();
    const wallet = this.mpcWalletsById.get(normalizedWalletId);
    if (!wallet?.id) {
      showError('未找到 MPC 钱包');
      return;
    }
    if (typeof this.wallet.deleteMpcWallet !== 'function') {
      showError('当前版本不支持删除 MPC 钱包');
      return;
    }
    try {
      const password = await this.promptPassword?.({
        title: '删除 MPC 钱包',
        confirmText: '确认删除',
        placeholder: '输入钱包密码',
        onConfirm: async (input) => {
          if (!input || input.length < 8) {
            throw new Error('密码至少需要8位字符');
          }
        }
      });
      if (!password) return;
      showWaiting();
      const result = await this.wallet.deleteMpcWallet({
        walletId: normalizedWalletId,
        password,
      });
      if (!result?.success) {
        throw new Error(result?.error || '删除 MPC 钱包失败');
      }
      if (this.activeMpcWalletId === normalizedWalletId) {
        this.closeMpcWalletDetail();
      }
      this.mpcWalletsById.delete(normalizedWalletId);
      await this.loadWalletList();
      await this.onWalletUpdated?.();
      showSuccess('MPC 钱包已删除');
    } catch (error) {
      showError(error?.message || '删除 MPC 钱包失败');
    } finally {
      hideWaiting();
    }
  }
}
