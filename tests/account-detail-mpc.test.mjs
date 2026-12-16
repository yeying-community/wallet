import test from 'node:test';
import assert from 'node:assert/strict';
import { createDocument } from './_helpers/dom-stub.js';
import { AccountDetailController } from '../js/controller/account/account-detail-controller.js';

test('MPC 账户详情展示钱包级信息，并可进入 MPC 详情与请求列表', async () => {
  const { document, elements } = createDocument({
    accountDetailPage: { tagName: 'div', _classes: 'page hidden' },
    accountDetailAvatar: { tagName: 'div' },
    accountDetailNameText: { tagName: 'div' },
    accountDetailNameInput: { tagName: 'input' },
    accountDetailIndex: { tagName: 'span' },
    accountDetailAddress: { tagName: 'div' },
    accountDetailQrSize: { tagName: 'select', value: '160' },
    accountDetailQr: { tagName: 'div' },
    accountDetailMpcSection: { tagName: 'div', _classes: 'hidden' },
    accountDetailMpcName: { tagName: 'div' },
    accountDetailMpcAddress: { tagName: 'div' },
    accountDetailMpcStatus: { tagName: 'div' },
    accountDetailMpcThreshold: { tagName: 'div' },
    accountDetailMpcParticipants: { tagName: 'div' },
    openAccountMpcDetailBtn: { tagName: 'button' },
    openAccountMpcRequestsBtn: { tagName: 'button' }
  });
  globalThis.document = document;
  globalThis.window = { refreshWalletSelects: () => {} };
  const openedMpcDetail = [];
  const openedMpcRequests = [];
  try {
    const controller = new AccountDetailController({
      wallet: {
        getAccountById: async () => ({
          id: 'mpc:mpc-1',
          walletId: 'mpc-1',
          walletType: 'mpc',
          type: 'mpc',
          name: '团队金库',
          address: '0x084A6171f6eCf0A4C8fA1C88ce53Cf725a23E630'
        }),
        getMpcSessions: async () => ({
          success: true,
          wallet: {
            id: 'mpc-1',
            name: '团队金库',
            type: 'mpc',
            status: 'active',
            signingStatus: 'available',
            address: '0x084A6171f6eCf0A4C8fA1C88ce53Cf725a23E630',
            threshold: 2,
            participants: [
              '0x1111111111111111111111111111111111111111',
              '0x2222222222222222222222222222222222222222'
            ]
          },
          sessions: []
        })
      },
      onOpenMpcWalletDetail: (walletId) => openedMpcDetail.push(walletId),
      onOpenMpcWalletRequests: (walletId) => openedMpcRequests.push(walletId)
    });
    controller.bindEvents();

    await controller.openAccountDetails('mpc:mpc-1');

    assert.equal(elements.accountDetailMpcSection.classList.contains('hidden'), false);
    assert.equal(elements.accountDetailMpcName.textContent, '团队金库');
    assert.equal(elements.accountDetailMpcStatus.textContent, '可签名');
    assert.equal(elements.accountDetailMpcThreshold.textContent, '2 / 2');
    assert.match(elements.accountDetailMpcParticipants.innerHTML, /0x1111111111111111111111111111111111111111/);
    assert.match(elements.accountDetailMpcParticipants.innerHTML, /0x2222222222222222222222222222222222222222/);

    elements.openAccountMpcDetailBtn.dispatchEvent({ type: 'click' });
    elements.openAccountMpcRequestsBtn.dispatchEvent({ type: 'click' });
    assert.deepEqual(openedMpcDetail, ['mpc-1']);
    assert.deepEqual(openedMpcRequests, ['mpc-1']);
  } finally {
    delete globalThis.document;
    delete globalThis.window;
  }
});

test('普通账户详情不显示 MPC 钱包区块', async () => {
  const { document, elements } = createDocument({
    accountDetailPage: { tagName: 'div', _classes: 'page hidden' },
    accountDetailAvatar: { tagName: 'div' },
    accountDetailNameText: { tagName: 'div' },
    accountDetailNameInput: { tagName: 'input' },
    accountDetailIndex: { tagName: 'span' },
    accountDetailAddress: { tagName: 'div' },
    accountDetailQrSize: { tagName: 'select', value: '160' },
    accountDetailQr: { tagName: 'div' },
    accountDetailMpcSection: { tagName: 'div', _classes: '' }
  });
  globalThis.document = document;
  globalThis.window = { refreshWalletSelects: () => {} };
  try {
    const controller = new AccountDetailController({
      wallet: {
        getAccountById: async () => ({
          id: 'wallet_1_0',
          name: '主账户',
          address: '0x084A6171f6eCf0A4C8fA1C88ce53Cf725a23E630'
        })
      }
    });
    controller.bindEvents();
    await controller.openAccountDetails('wallet_1_0');
    assert.equal(elements.accountDetailMpcSection.classList.contains('hidden'), true);
  } finally {
    delete globalThis.document;
    delete globalThis.window;
  }
});


test('MPC 账户详情将安全配置纳入创建状态，签名就绪前不提前完成', () => {
  const controller = new AccountDetailController({ wallet: {} });
  const wallet = { status: 'active', address: '0x1', signingStatus: 'unavailable' };
  assert.equal(controller.formatMpcWalletStatus(wallet), '创建中');
  assert.equal(controller.formatMpcWalletStatus({ ...wallet, auxInfoStatus: 'failed' }), '创建失败，可继续创建');
  assert.equal(controller.formatMpcWalletStatus({ ...wallet, signingStatus: 'available' }), '可签名');
});
