import test from 'node:test'
import assert from 'node:assert/strict'
import {
	conflictTarget,
	consumeSwitchNotice,
	memberKeyword,
	parseTenants,
	loginRetrySeconds,
	continueInvitation as enter,
} from '../src/utils/iam.ts'
import { invitationLogin, watchIdentity } from '../src/utils/session-sync.ts'

const continueInvitation = enter.bind(null, invitationLogin)

test('仅切企会话冲突在重载后提示一次，其他冲突仍按原路径重载', t => {
	const { tab } = invitationTabs(t)
	const win = tab()
	const base = '/admin/'
	watchIdentity(win, base).reload(conflictTarget('/v1/bff/switch-tenant', 'SESSION_CHANGED'))
	const target = win.location.replace.mock.calls[0].arguments[0]
	const location = new URL(target, win.location.origin)
	assert.equal(location.pathname, base)
	win.location = location
	win.history.replaceState = (_, _title, url) => {
		location.href = new URL(url, location.origin).href
	}
	assert.equal(consumeSwitchNotice(win, base), true)
	assert.equal(location.search, '')
	assert.equal(consumeSwitchNotice(win, base), false)
	assert.equal(conflictTarget('/v1/stores', 'SESSION_CHANGED'), '')
	assert.equal(conflictTarget('/v1/bff/switch-tenant', 'TENANT_MISMATCH'), '')
})

test('目录查询规范化手机号并拒绝不完整数字', () => {
	assert.throws(() => memberKeyword('123'), /四位/)
	assert.equal(memberKeyword(' +86 138 0000 1234 '), '13800001234')
	assert.equal(memberKeyword('1234'), '1234')
	assert.equal(memberKeyword(' 李 Lei '), '李 Lei')
})
test('候选只归当前账号和企业', () => {
	const value = { account_id: 'me', tenant_id: 'A', tenants: [] }
	assert.deepEqual(parseTenants(value, 'me', 'A'), [])
	assert.throws(() => parseTenants(value, 'other', 'A'))
	assert.throws(() => parseTenants(value, 'me', 'B'))
})
test('邀请在路由前清理，无法接续时终止，不回退普通登录', async () => {
	const context = 'x'.repeat(43)
	const target = 'https://iam.test/oauth2/authorize?invitation_context=' + context
	for (const rejected of [true, false]) {
		const events = []
		const win = {
			location: {
				origin: 'https://store.test',
				pathname: '/',
				search: '',
				hash: '#invitation_context=' + context,
				replace: url => events.push(url),
			},
			history: { replaceState: (_s, _unused, path) => events.push(path) },
			fetch: async (url, init) => {
				events.push(url.pathname)
				assert.deepEqual(JSON.parse(init.body), { invitation_context: context })
				assert.equal(init.headers['X-Invitation-Entry'], '1')
				return Response.json({ code: 0, data: { authorization_url: target } }, { status: rejected ? 403 : 200 })
			},
		}
		assert.equal(await continueInvitation(win, '/', '/api'), true)
		assert.deepEqual(events, ['/', '/api/v1/bff/invitation', rejected ? '/login?error=invitation' : target])
	}
})

function invitationTabs(t) {
	t.mock.method(globalThis, 'BroadcastChannel', function () {
		return { postMessage() {} }
	})
	function storage() {
		const data = new Map()
		return {
			getItem: key => data.get(key) ?? null,
			setItem: (key, value) => data.set(key, value),
			removeItem: key => data.delete(key),
		}
	}
	const localStorage = storage()
	const context = 'x'.repeat(43)
	const target = 'https://iam.test/oauth2/authorize?invitation_context=' + context
	function tab(hash = '') {
		return Object.assign(new EventTarget(), {
			location: {
				origin: 'https://store.test',
				pathname: '/',
				hash,
				search: '',
				replace: t.mock.fn(),
			},
			history: { replaceState: t.mock.fn() },
			document: new EventTarget(),
			sessionStorage: storage(),
			localStorage,
			fetch: t.mock.fn(async () => Response.json({ code: 0, data: { authorization_url: target } })),
		})
	}
	const invited = tab('#invitation_context=' + context)
	return { invited, target, peer: watchIdentity(tab(), '/'), tab }
}

test('邀请发起前取得身份锁，离站期间禁止切企、退出及另一次登录，回跳释放预约', async t => {
	const { invited, target, peer, tab } = invitationTabs(t)
	const send = t.mock.fn()
	const pending = 'store-copilot:identity:pending'
	const request = t.mock.fn((key, options, work) => {
		assert.equal(invited.history.replaceState.mock.callCount(), 1)
		assert.equal(key, 'store-copilot:identity')
		assert.equal(options.ifAvailable, true)
		return work({ name: key })
	})
	invited.navigator = { locks: { request } }
	const started = continueInvitation(invited, '/', '/api')
	assert.ok(invited.localStorage.getItem(pending))
	await assert.rejects(peer.switchTenant(send), /另一页/)
	await started
	assert.equal(request.mock.callCount(), 1)
	assert.deepEqual(invited.location.replace.mock.calls[0].arguments, [target])
	await assert.rejects(peer.logout(send), /另一页/)
	await assert.rejects(peer.login('/login'), /另一页/)
	assert.equal(send.mock.callCount(), 0)
	invited.location.hash = '#sso-success'
	invited.location.search = '?tenant_fallback=1'
	assert.equal(await continueInvitation(invited, '/', '/api'), false)
	assert.equal(invited.history.replaceState.mock.callCount(), 1)
	watchIdentity(invited, '/')
	assert.equal(invited.localStorage.getItem(pending), null)
	assert.match(invited.localStorage.getItem('store-copilot:identity'), /^login:/)
	await watchIdentity(tab(), '/').switchTenant(send)
	assert.equal(send.mock.callCount(), 1)
})

test('切企期间拒绝邀请，不发送授权请求或尝试普通登录', async t => {
	const { invited, peer } = invitationTabs(t)
	await peer.switchTenant(async () => {
		await continueInvitation(invited, '/', '/api')
		assert.equal(invited.fetch.mock.callCount(), 0)
		assert.deepEqual(invited.location.replace.mock.calls[0].arguments, ['/login?error=invitation'])
	})
})

test('邀请接续失败后可在其他标签继续切企', async t => {
	const { invited, peer } = invitationTabs(t)
	invited.fetch.mock.mockImplementation(async () => new Response(null, { status: 503 }))
	await continueInvitation(invited, '/', '/api')
	assert.deepEqual(invited.location.replace.mock.calls[0].arguments, ['/login?error=invitation'])
	const send = t.mock.fn()
	await peer.switchTenant(send)
	assert.equal(send.mock.callCount(), 1)
})

test('登录限流及临时故障按绝对时间倒计时，刷新不延长且不接受非预期参数', () => {
	const now = 1_800_000_000_000
	const until = String(now + 5000)
	for (const reason of ['limited', 'service']) {
		assert.equal(loginRetrySeconds(reason, until, now), 5)
		assert.equal(loginRetrySeconds(reason, until, now + 2300), 3)
		assert.equal(loginRetrySeconds(reason, until, now + 5000), 0)
		assert.equal(loginRetrySeconds(reason, until, now + 6000), 0)
	}
	assert.equal(loginRetrySeconds('denied', until, now), 0)
	for (const invalid of [[until], null, '5', until + '&code=secret', '9999999999999']) {
		assert.equal(loginRetrySeconds('limited', invalid, now), 0)
	}
})

import { parseProfile, sameView } from '../src/utils/profile.ts'
import { loadDashboard } from '../src/pages/home/dashboard.ts'
import { managementEntries, available } from '../src/utils/entries.ts'
const uid = n => String(n).repeat(8) + '-0000-4000-8000-000000000000'
const profile = {
	account_id: uid(1),
	tenant_id: uid(2),
	membership_id: uid(3),
	session_ref: 'a'.repeat(64),
	client_id: 'web',
	display_name: '甲',
	context_version: '9007199254740993',
	access: 'AUTHORIZED',
	roles: [4, 5].map(n => ({ id: uid(n), name: '管理', kind: 'CUSTOM' })),
	current_role_id: uid(4),
	grant_id: uid(6),
	permissions: ['store.read'],
	region_ids: [],
	stores: [],
	tenant_scope: true,
}

test('同权同名角色、换任职、换号、A→B→A 均淘汰旧表单，未选择不能附权', () => {
	const a = parseProfile(profile)
	for (const patch of [
		{ current_role_id: uid(5), grant_id: uid(7) },
		{ membership_id: uid(8) },
		{ account_id: uid(9) },
		{ context_version: '9007199254740995' },
		{ session_ref: 'b'.repeat(64) },
	])
		assert.equal(sameView(a, parseProfile({ ...profile, ...patch })), false)
	for (const patch of [
		{ user_id: uid(1) },
		{ context_version: 1 },
		{ current_role_id: null },
		{ roles: [] },
		{ permissions: ['a', 'a'] },
		{ grant_id: null },
	])
		assert.throws(() => parseProfile({ ...profile, ...patch }))
	for (const access of ['BASIC', 'NONE'])
		assert.equal(
			parseProfile({
				...profile,
				current_role_id: null,
				grant_id: null,
				roles: [],
				access,
				tenant_scope: false,
				permissions: [],
			}).access,
			access,
		)
})
test('首页请求各自授权，按任职跨页去重，失败不显示为零，直达按查看权限', async () => {
	const calls = []
	async function read(path, params) {
		calls.push(path)
		if (path === 'grants')
			return {
				items: (params.cursor ? [1, 2] : [1]).map(n => ({ membership_id: uid(n) })),
				next_cursor: params.cursor ? null : 'next',
			}
		if (path === 'tags') return [{ items: [{ status: 'ENABLED' }, { status: 'DISABLED' }] }]
		if (path === 'work/members')
			return {
				items: [
					{ roles: [], membershipId: uid(3), assigneeCount: 1, reviewerCount: 0, pendingInspectionCount: 0 },
				],
			}
		throw Error('unavailable')
	}
	assert.deepEqual(await loadDashboard(['store.create', 'role.read'], read), {})
	assert.deepEqual(calls, [])
	assert.deepEqual(await loadDashboard(['grant.read'], read), { members: 2 })
	assert.deepEqual(calls, ['grants', 'grants'])
	const result = await loadDashboard(['store.read', 'tag.read', 'handover.preview'], read)
	assert.equal(result.alerts.length, 1)
	assert.equal(result.tags, 1)
	assert.equal(result.stores, undefined)
	assert.deepEqual(
		managementEntries.filter(e => available(e, ['rule.read', 'role.read', 'store.create'])).map(e => e.path),
		['/roles', '/tag-dict'],
	)
})

test('切企后重读已关闭的来源会话时退出重载循环，业务请求仍先同步本人', t => {
	const { tab } = invitationTabs(t)
	const win = tab()
	const base = '/admin/'
	assert.equal(conflictTarget('/v1/stores', 'SESSION_CHANGED'), '')
	watchIdentity(win, base).reload(conflictTarget('/v1/bff/session', 'SESSION_CHANGED'))
	assert.equal(win.location.replace.mock.calls[0].arguments[0], base + 'login?error=sso')
})

test('门店档案不再接受旧的微信场景字段', () => {
	const store = {
		id: uid(7),
		region_id: uid(8),
		name: '一店',
		store_code: 'S1',
		status: 'ACTIVE',
		lifecycle_stage: 'REGULAR',
	}
	assert.equal(parseProfile({ ...profile, stores: [store] }).stores.length, 1)
	assert.throws(() => parseProfile({ ...profile, stores: [{ ...store, subscription_scenes: [] }] }))
})

test('管理菜单逐项匹配查看权，未知操作和其他入口的权限不放行', () => {
	const entries = {
		'/org': ['region.read', 'store.read', 'store.default.read'],
		'/member': ['member.read', 'grant.read', 'departure.preview'],
		'/roles': ['role.read'],
		'/member/handover': ['handover.preview'],
		'/tag-dict': ['tag.read', 'keyword.read', 'rule.read'],
	}
	const visible = (code, tenant = true) =>
		managementEntries.filter(entry => available(entry, [code], tenant)).map(entry => entry.path)
	assert.deepEqual(managementEntries.map(entry => entry.path), Object.keys(entries))
	for (const [path, codes] of Object.entries(entries)) {
		for (const code of codes) assert.deepEqual(visible(code), [path])
	}
	assert.deepEqual(visible('departure.preview', false), [])
	assert.deepEqual(visible('unknown.read'), [])
})
