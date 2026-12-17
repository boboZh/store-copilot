import test from 'node:test'
import assert from 'node:assert/strict'
import useTable from '../src/hooks/useTable.ts'
import { hasPermission } from '../src/utils/permission.ts'

test('public access and exact permission matching', () => {
	assert.equal(hasPermission(undefined, []), true)
	assert.equal(hasPermission('user:edit', ['user:view']), false)
	assert.equal(hasPermission(['user:view', 'user:edit'], ['user:view']), false)
	assert.equal(hasPermission(['user:view', 'user:edit'], ['user:view', 'user:edit']), true)
})

function createTable() {
	const requests = []
	const table = useTable(params => {
		const deferred = Promise.withResolvers()
		requests.push({ params, ...deferred })
		return deferred.promise
	})
	return { table, requests }
}

test('an older response cannot overwrite a newer search', async () => {
	const { table, requests } = createTable()
	const first = table.handleQuery({ keyword: 'old' })
	const second = table.handleQuery({ keyword: 'new' })
	requests[1].resolve({ list: ['new'], total: 1 })
	await second
	requests[0].resolve({ list: ['old'], total: 99 })
	await first
	assert.deepEqual(table.tableData.value, ['new'])
	assert.equal(table.total.value, 1)
})

test('an older failure cannot clear newer data', async () => {
	const { table, requests } = createTable()
	const first = table.handleQuery()
	const second = table.handleQuery()
	requests[1].resolve({ list: ['new'], total: 1 })
	await second
	requests[0].reject(new Error('old request failed'))
	await first
	assert.deepEqual(table.tableData.value, ['new'])
	assert.equal(table.error.value, null)
})

test('loading stays active while the latest request is pending', async () => {
	const { table, requests } = createTable()
	const first = table.handleQuery()
	const second = table.handleQuery()
	requests[0].resolve({ list: [], total: 0 })
	await first
	assert.equal(table.loading.value, true)
	requests[1].resolve({ list: [], total: 0 })
	await second
	assert.equal(table.loading.value, false)
})

test('pagination keeps search conditions, resets page size and excludes total', async () => {
	const queries = []
	const table = useTable(async params => {
		queries.push(params)
		return { list: [], total: 100 }
	})
	await table.handleQuery({ keyword: 'store' })
	await table.handlePageChange(3)
	assert.deepEqual(queries[1], { keyword: 'store', pageNo: 3, pageSize: 20 })
	await table.handleSizeChange(50)
	assert.deepEqual(queries[2], { keyword: 'store', pageNo: 1, pageSize: 50 })
	await table.handleQuery({ keyword: 'other' })
	assert.equal(table.pageNo.value, 1)
})

test('the latest failure clears stale results and exposes its cause', async () => {
	const failure = new Error('offline')
	let fail = false
	const table = useTable(async () => {
		if (fail) throw failure
		return { list: ['old'], total: 1 }
	})
	await table.handleQuery()
	fail = true
	await table.handleRefresh()
	assert.deepEqual(table.tableData.value, [])
	assert.equal(table.total.value, 0)
	assert.equal(table.error.value, failure)
	assert.equal(table.loading.value, false)
})
