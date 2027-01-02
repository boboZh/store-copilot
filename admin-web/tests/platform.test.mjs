import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { summary, viewKey, switched, choices, nodes, actions, lossAlerts } from '../../shared/platform-v2.ts'
const uuid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const base = {
	session_ref: 'a'.repeat(64),
	tenant_id: uuid(1),
	account_id: uuid(2),
	membership_id: uuid(3),
	client_id: 'client',
	display_name: '甲',
	context_version: '99999999999999999',
}
const selection = { role_id: uuid(4), grant_id: uuid(5) }
const view = { kind: 'STORE', id: uuid(6) }
test('本人资料封闭解析，切换不丢失大版本精度', () => {
	const before = summary({ ...base, access: 'SELECT_VIEW', selection })
	const after = summary({ ...base, access: 'READY', selection, view, context_version: '100000000000000000' })
	switched(before, after, selection, view)
	assert.throws(() => switched(before, before, selection, view))
	assert.throws(() =>
		switched(after, { ...after, grant_id: uuid(7), selection: { ...selection, grant_id: uuid(7) } }, selection),
	)
	assert.throws(() => summary({ ...after, permissions: [] }))
	assert.throws(() => summary({ ...base, access: 'SELECT_ROLE', view }))
	assert.notEqual(viewKey(view), viewKey({ kind: 'ORG', id: view.id }))
})
test('拒绝缺少全范围标志、用途不符或重复的节点', () => {
	const page = {
		org_authz_version: 1,
		authz_version: 2,
		items: [{ ...selection, scope_type: 'TENANT', name: '总部' }],
	}
	assert.throws(() => choices(page))
	assert.equal(
		choices({ ...page, items: [{ ...page.items[0], can_use_tenant_view: false }] }).items[0].can_use_tenant_view,
		false,
	)
	const item = {
		id: uuid(7),
		name: '区域',
		kind: 'REGION',
		parent_id: uuid(9),
		status: 'ACTIVE',
		effective_status: 'DISABLED',
		revision: 1,
	}
	const list = { org_authz_version: 1, items: [item], next_cursor: 'next' }
	assert.equal(nodes(list, { purpose: 'OPEN' }).next_cursor, 'next')
	assert.throws(() => nodes(list, { purpose: 'NEW' }))
	assert.throws(() => nodes({ ...list, items: [item, item] }, { purpose: 'HISTORY' }))
})
test('不能以不完整或自相矛盾的结果显示按钮', () => {
	const result = {
		available_actions: ['tag.read'],
		operation_results: [{ operation: 'tag.read', allowed: true, restriction: 'NONE' }],
	}
	assert.deepEqual(actions(result, ['tag.read']), ['tag.read'])
	assert.throws(() => actions(result, ['tag.read', 'rule.read']))
	assert.throws(() => actions({ ...result, available_actions: [] }, ['tag.read']))
})
test('角标读取冻结的正反例', () => {
	const f = JSON.parse(readFileSync(new URL('../../docs/contracts/store-v2/loss-alerts.json', import.meta.url)))
	for (const c of [f.hit, f.cleared]) assert.deepEqual(lossAlerts(c, f.request.store_ids), c.alert_store_ids)
	for (const c of [...f.invalid_responses, ...f.invalid_subsets])
		assert.throws(() => lossAlerts(c, f.request.store_ids))
})
