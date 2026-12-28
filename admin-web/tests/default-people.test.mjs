import test from 'node:test'
import assert from 'node:assert/strict'
import { choices, selection, label, statuses } from '../src/pages/org/default-people.ts'
test('name matches cannot retain an old appointment and an empty choice stays empty', () => {
	const p = { name: '林禾', membership_id: 'm2' }
	assert.equal(choices('m1', [p]), false)
	assert.equal(choices('m2', [p]), true)
	assert.equal(choices(null, [p]), true)
	assert.notEqual(label(p), label({ ...p, membership_id: 'm1' }))
	assert.equal(new Set(Object.values(statuses)).size, 6)
})
test('both duties may refer to the same appointment and clear separately', () => {
	assert.deepEqual(selection('m1', 'm1'), { assignee_membership_id: 'm1', reviewer_membership_id: 'm1' })
	assert.deepEqual(selection('', 'm1'), { assignee_membership_id: null, reviewer_membership_id: 'm1' })
	assert.deepEqual(selection(null, undefined), { assignee_membership_id: null, reviewer_membership_id: null })
})
