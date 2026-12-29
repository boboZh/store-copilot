import test from 'node:test'
import assert from 'node:assert/strict'
import { permissionTree } from '../src/pages/role/permission-tree.ts'
import {
	permitted,
	options,
	roleName,
	memberLabel,
	grantTargets,
	useRolePeople,
	useCommit,
	key,
	decode,
} from '../src/pages/role/access.ts'
test('requires both the current operation and a complete allowed row, and protects builtins', () => {
	const update = 'grant.update',
		row = { allowed_operations: [update] }
	assert.equal(permitted([], row, update), false)
	assert.equal(permitted([update], { allowed_operations: [] }, update), false)
	assert.equal(permitted([update], row, update), true)
	for (const kind of ['ADMIN', 'PRESET'])
		assert.equal(permitted(['role.delete'], { kind, allowed_operations: ['role.delete'] }, 'role.delete'), false)
	assert.equal(permitted(['role.copy'], { kind: 'PRESET', allowed_operations: ['role.copy'] }, 'role.copy'), true)
})
test('unknown and duplicate names never imply a fixed job', () => {
	assert.equal(roleName([], 'MANAGER'), '角色名称不可见')
	assert.equal(
		roleName(
			[
				{ id: 'a', name: '采购' },
				{ id: 'b', name: '采购' },
			],
			'b',
		),
		'采购 · b',
	)
})
test('membership IDs distinguish grant targets even when people share the same name', () => {
	const members = ['a', 'b'].map(membership_id => ({ membership_id, name: '同名' }))
	assert.deepEqual(members.map(memberLabel), ['同名 · a', '同名 · b'])
})
test('without role.read, grants supply the eligible IDs and distinct labels without a directory', () => {
	const ids = ['a', 'b']
	assert.deepEqual(grantTargets(ids), ['a', 'b'])
	assert.deepEqual(grantTargets([]), [])
	assert.deepEqual(
		ids.map(id => roleName([], id, true)),
		['角色名称不可见 · a', '角色名称不可见 · b'],
	)
})
test('a readable role directory can narrow but never expand server eligibility', () => {
	const roles = [
		{ id: 'a', kind: 'CUSTOM', status: 'ACTIVE', name: '采购' },
		{ id: 'b', kind: 'CUSTOM', status: 'DISABLED' },
		{ id: 'c', kind: 'ADMIN', status: 'ACTIVE' },
		{ id: 'd', kind: 'PRESET', status: 'ACTIVE' },
	]
	assert.deepEqual(grantTargets(['a', 'b', 'c', 'unknown'], roles), ['a'])
	assert.deepEqual(grantTargets(['a'], []), [])
	assert.equal(roleName(roles, 'a', true), '采购')
})
test('associated members can fail and retry independently, ignoring late results after changing roles', async () => {
	let resolveOld
	const old = new Promise(resolve => {
		resolveOld = resolve
	})
	let attempts = 0
	const { people, loading, failed, load } = useRolePeople(async id => {
		if (id === 'old') return old
		if (++attempts === 1) throw { response: { status: 503 } }
		return [{ role_id: id }]
	})
	assert.equal(attempts, 0)
	const pending = load('old')
	assert.equal(loading.value, true)
	await load('current')
	assert.equal(failed.value, true)
	assert.equal(loading.value, false)
	assert.deepEqual(people.value, [])
	await load('current')
	resolveOld([{ role_id: 'old' }])
	await pending
	assert.equal(failed.value, false)
	assert.deepEqual(people.value, [{ role_id: 'current' }])
	await load()
	assert.deepEqual(people.value, [])
	assert.equal(attempts, 2)
})
test('region boundaries keep descendants and distinguish same-name stores', () => {
	const regions = ['a', 'b', 'c'].map(id => ({
		id,
		name: id,
		status: 'ACTIVE',
		path: id === 'b' ? '/a/b/' : '/' + id + '/',
	}))
	const stores = regions.map(r => ({ status: 'ACTIVE', id: r.id, name: '同名', store_code: r.id, region_id: r.id }))
	const result = options([decode('Ra')], regions, stores)
	assert.deepEqual(
		result.map(c => key(decode(c.value))),
		['Ra', 'Rb', 'Sa', 'Sb'],
	)
	assert.deepEqual(
		result.slice(2).map(c => c.label),
		['同名 · a', '同名 · b'],
	)
})
test('a duplicate click submits once, conflicts and revocation invalidate the form without replay', async () => {
	let sent = 0,
		reads = 0,
		done = 0
	const { commit, error } = useCommit(
		() => done++,
		async () => {
			reads++
		},
	)
	const send = async () => {
		sent++
	}
	await Promise.all([commit(send), commit(send)])
	assert.deepEqual([done, sent], [1, 1])
	for (const status of [409, 403]) {
		await commit(async () => {
			sent++
			throw { isAxiosError: true, response: { status, data: { message: '引用已变化' } } }
		})
		assert.equal(error.value, '引用已变化')
	}
	assert.deepEqual([done, sent, reads], [1, 3, 2])
})

test('权限树按端归类，同名模块相互独立，模块内保留目录顺序', () => {
	const items = [
		{ code: 'receive', module: '交接', clients: ['SERVER'] },
		{ code: 'view', module: '交接', clients: ['WECHAT_MINI'] },
		{ code: 'read', module: '交接', clients: ['WEB'] },
		{ code: 'assign', module: '人员', clients: ['WEB'] },
		{ code: 'transfer', module: '交接', clients: ['WEB'] },
	]
	const groups = permissionTree(items)
	assert.deepEqual(
		groups.map(group => group.title),
		['管理后台', '小程序', '服务端资格'],
	)
	assert.deepEqual(groups[0].modules.get('交接'), [items[2], items[4]])
	assert.deepEqual(groups[1].modules.get('交接'), [items[1]])
	assert.deepEqual(groups[2].modules.get('交接'), [items[0]])
	assert.deepEqual(groups[0].rows, items.slice(2))
	assert.deepEqual(permissionTree([]), [])
})

test('跨端权限只展示一次，端的排列顺序不影响归组', () => {
	const items = [
		{ code: 'read', module: '门店', clients: ['WEB', 'WECHAT_MINI'] },
		{ code: 'update', module: '门店', clients: ['WECHAT_MINI', 'WEB'] },
	]
	const groups = permissionTree(items)
	assert.equal(groups.length, 1)
	assert.equal(groups[0].title, '管理后台 / 小程序')
	assert.deepEqual(groups[0].modules.get('门店'), items)
})
