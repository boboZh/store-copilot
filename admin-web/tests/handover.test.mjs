import test from 'node:test'
import assert from 'node:assert/strict'
import { matchRow, pending } from '../src/pages/member/handover.ts'
import { managementEntries, available } from '../src/utils/entries.ts'
test('handover selects the specified membership and store and counts each responsibility', () => {
	const row = {
		membershipId: 'm',
		storeId: 's',
		roles: [],
		assigneeCount: 2,
		reviewerCount: 2,
		pendingInspectionCount: 1,
	}
	assert.equal(pending(row), 5)
	assert.equal(matchRow(row, 'm', 's', 'unbound'), true)
	assert.equal(matchRow(row, 'new', 's', 'all'), false)
	assert.equal(matchRow(row, 'm', 't', 'pending'), false)
	assert.equal(matchRow({ ...row, roles: [{ name: '一' }] }, 'm', 's', 'unbound'), false)
	const entry = managementEntries.find(e => e.path === '/member/handover')
	assert.equal(available(entry, ['handover.submit']), false)
	assert.equal(available(entry, ['handover.preview']), true)
})
