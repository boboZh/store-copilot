const assert = require('node:assert/strict');
const { test } = require('node:test');
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { setup } = require('./report-helper.cjs');

function checkIcon(name) {
  const file = join(__dirname, '../src/static/icons', name + '.png');
  assert.ok(existsSync(file), name);
}

test('待办状态与风险独立，待复核及待验收使用提醒色', () => {
  const { load } = setup();
  const { taskBadge } = load('pages/todo/presentation.ts');
  for (const [status, action_type, label, tone] of [
    ['TODO', 'COMPLIANCE_FIX', '待处理', 'neutral'],
    ['IN_PROGRESS_OR_VERIFY', 'COMPLIANCE_FIX', '待验收', 'warning'],
    ['IN_PROGRESS_OR_VERIFY', 'NEW_STORE_PREP', '待复核', 'warning'],
    ['IN_PROGRESS_OR_VERIFY', 'ACTION_PLAN', '处理中', 'info'],
    ['DONE', 'ACTION_PLAN', '已完成', 'success'],
    ['CLOSED', 'ACTION_PLAN', '已关闭', 'neutral'],
  ]) {
    const badge = taskBadge({ status, action_type, is_rejected: true, is_overdue: true });
    assert.equal(badge.label, label);
    assert.equal(badge.tone, tone);
    checkIcon(badge.icon);
  }
});

test('记事与巡查各处理阶段都有图标，失败不显示为已确认', () => {
  const { load } = setup();
  const { states, aiBadges } = load('pages/report/model.ts');
  for (const state of Object.keys(states)) checkIcon(aiBadges[state].icon);
  assert.equal(aiBadges.FAILED.tone, 'danger');
  assert.equal(aiBadges.PENDING_CONFIRM.tone, 'warning');
  assert.equal(aiBadges.CONFIRMED.tone, 'success');
});

test('原生三个底栏入口的普通与选中图标均可打包', () => {
  const { tabBar } = JSON.parse(readFileSync(join(__dirname, '../src/pages.json'), 'utf8'));
  assert.deepEqual(
    tabBar.list.map((item) => item.text),
    ['工作台', '待办', '我的'],
  );
  for (const { iconPath, selectedIconPath } of tabBar.list) {
    assert.notEqual(iconPath, selectedIconPath);
    for (const path of [iconPath, selectedIconPath]) {
      assert.ok(existsSync(join(__dirname, '../src', path)), path);
    }
  }
});
