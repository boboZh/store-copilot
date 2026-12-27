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
