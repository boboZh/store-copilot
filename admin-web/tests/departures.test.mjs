import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { decision, departureAccess, membership, handoverLink, historyFor } from '../src/pages/member/departure.ts'
import { managementEntries, available } from '../src/utils/entries.ts'
const permissions = ['departure.preview', 'departure.start', 'departure.complete']
const rights = departureAccess({ permissions, tenant_scope: true })
const former = {
	membership_id: randomUUID(),
	name: '林禾',
	status: 'OPEN',
	departure_id: randomUUID(),
	grants: [],
	stores: [],
}
const fresh = { ...former, membership_id: randomUUID(), status: 'NONE', departure_id: null }
test('tenant scope and preview are mandatory even when a write action is present', () => {
	const page = managementEntries.find(e => e.path === '/member')
	assert.equal(available(page, permissions, false), false)
	assert.equal(available(page, permissions.slice(1), true), false)
	assert.equal(available(page, permissions, true), true)
	assert.equal(departureAccess({ permissions, tenant_scope: false }).start, false)
	assert.equal(departureAccess({ permissions: permissions.slice(1), tenant_scope: true }).complete, false)
	assert.equal(rights.handover, false)
	assert.equal(rights.defaults, false)
	const reader = departureAccess({ permissions: ['departure.preview'], tenant_scope: true })
	assert.equal(decision(former, former.membership_id, reader), undefined)
	assert.equal(decision(fresh, fresh.membership_id, reader), undefined)
})
test('same-name memberships never share decisions or handover targets', () => {
	const id = former.membership_id
	assert.equal(membership(id), id)
	assert.equal(membership(former.name), '')
	assert.equal(membership([id, fresh.membership_id]), '')
	assert.equal(decision(former, fresh.membership_id, rights), undefined)
	assert.equal(decision(fresh, fresh.membership_id, rights), 'start')
	const row = { store_id: randomUUID(), pending_inspection_count: 1 }
	assert.deepEqual(handoverLink(former, row).query, { membership: id, store: row.store_id, departure: '1' })
	assert.equal(handoverLink(former, { ...row, pending_inspection_count: 0 }), undefined)
})
test('only confirmed empty remainders allow completion of an open case', () => {
	const check = p => decision(p, former.membership_id, rights)
	assert.equal(check(former), 'complete')
	for (const p of [
		undefined,
		{ ...former, stores: undefined },
		{ ...former, grants: null },
		{ ...former, status: 'DONE' },
		{ ...former, departure_id: null },
	])
		assert.equal(check(p), undefined)
	for (const row of [
		{ default_assignee: true },
		{ default_reviewer: true },
		{ blockers: ['处理中'] },
		{ assignee_count: 1 },
		{ reviewer_count: 1 },
		{ pending_inspection_count: 1 },
	])
		assert.equal(check({ ...former, stores: [row] }), undefined)
})
test('direct lookup uses the exact membership on later pages even with identical names', async () => {
	const calls = []
	const old = { ...former, removed_at: '2026-12-28T00:00:00Z' }
	async function history(name, cursor) {
		calls.push([name, cursor])
		return cursor ? { items: [old], next_cursor: null } : { items: [fresh], next_cursor: 'next' }
	}
	assert.equal(await historyFor(former, [fresh], history), old)
	assert.deepEqual(calls, [
		[former.name, undefined],
		[former.name, 'next'],
	])
	assert.equal(await historyFor(former, [old], history), old)
	assert.equal(calls.length, 2)
	assert.equal(await historyFor({ ...former, membership_id: randomUUID() }, [], history), undefined)
})
