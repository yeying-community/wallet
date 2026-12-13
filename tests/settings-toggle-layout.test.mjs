/**
 * 设置页开关布局回归测试。
 *
 * 隐藏 checkbox 若绝对定位但没有已定位祖先，浏览器在它获得焦点时可能
 * 按未滚动的布局位置滚动根文档；弹窗高度固定 600px，根文档一滚，设置页
 * 整体上移，底部就会露出白板。这里锁定修复所需的 CSS 锚点。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../css/settings.css', import.meta.url), 'utf8');
const html = readFileSync(new URL('../html/popup.html', import.meta.url), 'utf8');

function ruleBody(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  return match?.[1] || '';
}

test('设置页开关容器为隐藏 checkbox 提供定位锚点', () => {
  const toggleRule = ruleBody('.settings-section-toggle');
  assert.match(toggleRule, /position\s*:\s*relative\s*;/);
});

test('隐藏 checkbox 固定在开关容器左上角，避免焦点触发根文档滚动', () => {
  const inputRule = ruleBody(".settings-section-toggle input[type='checkbox']");
  assert.match(inputRule, /position\s*:\s*absolute\s*;/);
  assert.match(inputRule, /top\s*:\s*0\s*;/);
  assert.match(inputRule, /left\s*:\s*0\s*;/);
});

test('数据备份和云端密钥托管开关都使用统一的开关容器', () => {
  assert.match(
    html,
    /<label class="settings-toggle settings-section-toggle"[^>]*>[\s\S]*?id="backupSyncEnabledToggle"/
  );
  assert.match(
    html,
    /<label class="settings-toggle settings-section-toggle"[^>]*>[\s\S]*?id="custodyEnabledToggle"/
  );
});
