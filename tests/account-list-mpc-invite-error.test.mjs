import test from 'node:test';
import assert from 'node:assert/strict';
import { createDocument } from './_helpers/dom-stub.js';
import { AccountListController } from '../js/controller/account/account-list-controller.js';

test('MPC 邀请授权失效时显示可重试提示，而不是静默显示为空', async () => {
  const { document, elements } = createDocument({ walletList: { tagName: 'div' } });
  globalThis.document = document;
  try {
    const controller = new AccountListController({
      wallet: {
        listMpcInvites: async () => ({ success: false, error: 'Root issuer mismatch' })
      }
    });

    await controller.loadPendingMpcInvites();
    assert.match(controller.mpcInviteLoadError, /MPC 授权已失效/);

    controller.renderWalletList([]);
    assert.match(elements.walletList.innerHTML, /mpc-invite-load-error/);
    assert.match(elements.walletList.innerHTML, /MPC 邀请未加载/);
    assert.match(elements.walletList.innerHTML, /data-mpc-invite-retry/);
    assert.match(elements.walletList.innerHTML, /暂无钱包/);
  } finally {
    delete globalThis.document;
  }
});

test('MPC 邀请加载成功后清空错误状态', async () => {
  const { document } = createDocument({ walletList: { tagName: 'div' } });
  globalThis.document = document;
  try {
    const controller = new AccountListController({
      wallet: {
        listMpcInvites: async () => ({ success: true, items: [] })
      }
    });
    controller.mpcInviteLoadError = 'old error';

    await controller.loadPendingMpcInvites();
    assert.equal(controller.mpcInviteLoadError, '');
  } finally {
    delete globalThis.document;
  }
});
