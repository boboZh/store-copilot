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

import { loadDashboard, workTotals } from '../src/pages/home/dashboard.ts'
import { readFileSync } from 'node:fs'
test('V2 counts every open duty and does not infer a missing grant', async () => {
	const data = JSON.parse(readFileSync(new URL('../../docs/contracts/store-v2/work-members.json', import.meta.url)))
	const dashboard = await loadDashboard(
		['handover.preview'],
		async (path, params) => {
			assert.equal(path, 'work/members')
			assert.equal(params, undefined)
			return data
		},
		true,
	)
	assert.deepEqual(workTotals(dashboard.alerts), { assignee: 2, reviewer: 1, inspection: 1 })
	assert.equal(matchRow(data.items[0], null, null, 'unbound'), false)
	const legacy = await loadDashboard(
		['handover.preview'],
		async () => ({ items: [{ ...data.items[0], roles: [] }] }),
		true,
	)
	assert.equal(legacy.alerts, undefined)
})
