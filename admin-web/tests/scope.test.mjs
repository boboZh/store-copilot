import test from 'node:test'
import assert from 'node:assert/strict'
import { regionTree, canCreateRegion, canMove } from '../src/pages/org/scope-changes.ts'
import { activeRoots, decode, grantRoots, options, permitted, regionLabels } from '../src/pages/role/access.ts'
const regions = [
	{ id: 'a', name: '甲', parent_id: 'hidden', sort_order: 1 },
	{ id: 'b', name: '乙', parent_id: 'a', sort_order: 1 },
]
const stores = [{ id: 'A', region_id: 'a' }]
test('zero stores allows a tenant manager to start with a root, never a read-only or region-only user', () => {
	assert.deepEqual(regionTree([]), [])
	assert.equal(canCreateRegion(['region.create'], true, []), true)
	assert.equal(canCreateRegion(['region.read'], true, regions), false)
	assert.equal(canCreateRegion(['region.create'], false, []), false)
})
test('missing parent becomes a visible branch without inventing the ancestor', () => {
	const tree = regionTree(regions)
	assert.deepEqual(
		tree.map(r => r.id),
		['a'],
	)
	assert.equal(tree[0].children[0].id, 'b')
})
test('tree, destination and grant labels distinguish equal visible paths without revealing hidden parents', () => {
	const visible = [
		{ id: 'a', parent_id: 'hidden1', path: '/hidden1/a/', name: '北区' },
		{ id: 'b', parent_id: 'hidden2', path: '/hidden2/b/', name: '北区' },
		{ id: 'c', parent_id: 'a', path: '/hidden1/a/c/', name: '中心' },
		{ id: 'd', parent_id: 'b', path: '/hidden2/b/d/', name: '中心' },
		{ id: 'e', parent_id: null, path: '/e/', name: '中心' },
	].map(r => ({ ...r, status: 'ACTIVE', sort_order: 0 }))
	const { names, paths } = regionLabels(visible)
	assert.deepEqual([...names.values()], ['北区 · a', '北区 · b', '中心 · c', '中心 · d', '中心'])
	assert.deepEqual(
		[...paths.values()],
		['北区 · a', '北区 · b', '北区 · a / 中心 · c', '北区 · b / 中心 · d', '中心'],
	)
	assert.deepEqual(
		options([decode('T')], visible, []).slice(1),
		visible.map(r => ({ value: 'R' + r.id, label: '区域 · ' + paths.get(r.id) })),
	)
	assert.deepEqual(options([decode('Rb')], visible, []), [
		{ value: 'Rb', label: '区域 · 北区 · b' },
		{ value: 'Rd', label: '区域 · 北区 · b / 中心 · d' },
	])
})
test('move requires the operation, visible source and a different visible destination', () => {
	const move = (a, b, ops = ['store.move']) => canMove(ops, stores, regions, a, b)
	assert.equal(move('A', 'b'), true)
	assert.equal(move('A', 'b', ['store.read']), false)
	for (const pair of [
		['A', 'a'],
		['A', 'hidden'],
		['other', 'b'],
	])
		assert.equal(move(...pair), false)
})
test('explicit parent and child both remain selectable without the region directory', () => {
	const choices = options([decode('Rp'), decode('Rc')], [], [])
	assert.deepEqual(
		choices.map(c => c.value),
		['Rp', 'Rc'],
	)
	assert.deepEqual(decode(choices[1].value), { kind: 'REGION', region_id: 'c' })
})
test('editing a complete grant can retain a child without directory access or changing creation choices', () => {
	const boundary = [decode('Rp')]
	const ops = ['grant.update']
	const row = { use_scopes: [decode('Rc'), decode('Rd')], allowed_operations: ops }
	const values = roots => options(roots, [], []).map(c => c.value)
	assert.deepEqual(values(grantRoots(boundary, row, ops, false)), ['Rp', 'Rc', 'Rd'])
	assert.deepEqual(values(boundary), ['Rp'])
	assert.deepEqual(values(grantRoots(boundary, row, ops, true)), ['Rc', 'Rd'])
	assert.deepEqual(grantRoots(boundary, row, [], false), [])
	assert.deepEqual(grantRoots(boundary, { ...row, allowed_operations: [] }, ops, false), [])
})
test('self edits exclude disabled roots and their descendants but preserve independent coverage', () => {
	const tree = [
		{ id: 'a', name: '甲', status: 'ACTIVE', path: '/a/' },
		{ id: 'b', name: '乙', status: 'DISABLED', path: '/b/' },
		{ id: 'c', name: '丙', status: 'ACTIVE', path: '/b/c/' },
	]
	const shops = [
		{ id: '1', region_id: 'b', status: 'ACTIVE' },
		{ id: '2', region_id: 'c', status: 'ACTIVE' },
		{ id: '3', region_id: 'a', status: 'DISABLED' },
	]
	const available = ids => options(activeRoots(ids.map(decode), tree, shops), tree, shops).map(c => c.value)
	assert.deepEqual(available(['Ra', 'Rb', 'S1', 'S3']), ['Ra'])
	assert.deepEqual(available(['Ra', 'Rb', 'S2']), ['Ra', 'S2'])
	assert.deepEqual(available(['Ra', 'Rb', 'Rc']), ['Ra', 'Rc', 'S2'])
	assert.deepEqual(activeRoots([decode('Rb')], [], []), [decode('Rb')])
})
test('own replacement only offers old coverage, with no intermediate revoke', () => {
	const choices = options(
		[decode('SA')],
		[],
		[
			{ ...stores[0], status: 'ACTIVE' },
			{ id: 'B', status: 'ACTIVE' },
		],
	)
	assert.deepEqual(
		choices.map(c => c.value),
		['SA'],
	)
})
test('full replacement of another member requires server approval for the entire row', () => {
	const op = 'grant.update'
	assert.equal(permitted([op], { allowed_operations: [] }, op), false)
	assert.equal(permitted([op], { allowed_operations: [op] }, op), true)
})
