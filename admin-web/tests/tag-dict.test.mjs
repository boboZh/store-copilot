import test from 'node:test'
import assert from 'node:assert/strict'
import { tagAccess, tagChanges } from '../src/utils/tag-access.ts'
import { managementEntries, available } from '../src/utils/entries.ts'

const access = (...permissions) => tagAccess({ tenant_scope: true, permissions })
test('the tenant scope is required, stores are optional and each read is independent', () => {
	const entry = managementEntries.find(e => e.path === '/tag-dict')
	for (const code of ['tag.read', 'rule.read', 'keyword.read']) assert.equal(available(entry, [code]), true)
	assert.equal(available(entry, ['rule.update', 'tag.create']), false)
	assert.equal(access('rule.read').rules, true)
	assert.equal(access('rule.read').editRules, false)
	assert.equal(access('rule.read').tags, false)
	assert.equal(access('keyword.read').tags, false)
	assert.equal(access('tag.read').keywords, false)
	assert.equal(tagAccess({ tenant_scope: false, permissions: ['tag.read'] }).tags, false)
})
test('promotion needs both creation and promotion rights', () => {
	assert.equal(access('keyword.promote').promote, false)
	assert.equal(access('tag.create').promote, false)
	assert.equal(access('tag.create', 'keyword.promote').promote, true)
})
test('status and content are checked independently and unchanged values are omitted', () => {
	const before = { name: '旧名', status: 'ENABLED', sort_order: 0, prompt_hint: null }
	const after = { ...before, name: '新名', status: 'DISABLED' }
	assert.deepEqual(tagChanges(before, after, access('tag.read')), {})
	assert.deepEqual(tagChanges(before, after, access('tag.update')), { name: '新名' })
	assert.deepEqual(tagChanges(before, after, access('tag.status')), { status: 'DISABLED' })
	assert.deepEqual(tagChanges(before, after, access('tag.update', 'tag.status')), {
		name: '新名',
		status: 'DISABLED',
	})
})
