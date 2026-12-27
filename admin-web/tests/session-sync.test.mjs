import test from 'node:test'
import assert from 'node:assert/strict'
import { watchIdentity } from '../src/utils/session-sync.ts'

function browser(t) {
	const storage = new Map()
	const channels = []
	t.mock.method(globalThis, 'BroadcastChannel', function () {
		const channel = {
			postMessage(data) {
				for (const other of channels) if (other !== channel) other.onmessage({ data })
			},
		}
		channels.push(channel)
		return channel
	})
	return (hash = '') => {
		const redirects = []
		const session = new Map()
		const win = Object.assign(new EventTarget(), {
			location: {
				hash,
				pathname: '/',
				search: '',
				replace: path => redirects.push(path),
				assign: path => redirects.push(path),
			},
			history: {
				replaceState: () => {
					win.location.hash = ''
				},
			},
			document: new EventTarget(),
			sessionStorage: {
				getItem: key => session.get(key) ?? null,
				setItem: (key, value) => session.set(key, value),
				removeItem: key => session.delete(key),
			},
			localStorage: {
				removeItem: key => storage.delete(key),
				getItem: key => storage.get(key) ?? null,
				setItem: (key, value) => storage.set(key, value),
			},
		})
		return { win, redirects, sync: watchIdentity(win, '/'), storage, channels }
	}
}

test('SSO reloads older tabs once, consuming the callback without a loop', t => {
	const tab = browser(t)
	const old = tab()
	const current = tab('#sso-success')
	assert.equal(current.win.location.hash, '')
	assert.deepEqual(current.redirects, [])
	assert.deepEqual(old.redirects, ['/'])
	old.sync.change('expired')
	assert.deepEqual(current.redirects, [])
	assert.equal(old.sync.check(), false)
})

for (const event of ['tenant', 'role', 'account', 'logout', 'expired']) {
	test(event + ' terminates forms in both tabs', t => {
		const tab = browser(t)
		const a = tab(),
			b = tab()
		a.sync.change(event)
		const target = ['logout', 'expired'].includes(event) ? '/login' : '/'
		assert.deepEqual(a.redirects, [target])
		assert.deepEqual(b.redirects, [target])
		assert.equal(b.sync.check(), false)
	})
}

test('missed notification is caught on resume or before sending', t => {
	const tab = browser(t)
	const a = tab(),
		b = tab(),
		c = tab()
	a.storage.set('store-copilot:identity', 'tenant:changed')
	a.win.dispatchEvent(new Event('pageshow'))
	b.win.document.dispatchEvent(new Event('visibilitychange'))
	assert.equal(c.sync.check(), false)
	for (const page of [a, b, c]) assert.deepEqual(page.redirects, ['/'])
})

test('storage fallback uses the latest event even when notifications arrive late', t => {
	const tab = browser(t)
	const a = tab()
	a.storage.set('store-copilot:identity', 'logout:latest')
	const event = new Event('storage')
	Object.assign(event, { key: 'store-copilot:identity', newValue: 'login:previous' })
	a.win.dispatchEvent(event)
	a.win.dispatchEvent(event)
	assert.deepEqual(a.redirects, ['/login'])
})

test('failed logout preserves both tabs and allows restore and retry', async t => {
	const tab = browser(t)
	const source = tab()
	const other = tab()
	await assert.rejects(
		source.sync.logout(async () => {
			throw new Error('offline')
		}),
		/offline/,
	)
	assert.deepEqual(source.redirects, [])
	assert.deepEqual(other.redirects, [])
	assert.equal(other.sync.check(), true)
	assert.equal(tab().sync.loginTarget(), '')
	await source.sync.logout(async () => {})
	assert.deepEqual(source.redirects, ['/login?error=portal'])
	assert.deepEqual(other.redirects, ['/login'])
})

test('a late logout response cannot override a newer login event', async t => {
	const tab = browser(t)
	const source = tab()
	let next
	await source.sync.logout(async () => {
		next = tab('#sso-success')
	})
	assert.deepEqual(next.redirects, [])
	assert.equal(next.sync.loginTarget(), '')
})

test('only the initiating tab navigates to the IAM portal', async t => {
	const tab = browser(t)
	const source = tab(),
		other = tab()
	await source.sync.logout(async () => 'https://iam.example.test/logout')
	assert.deepEqual(source.redirects, ['https://iam.example.test/logout'])
	assert.deepEqual(other.redirects, ['/login'])
})

test('unconfirmed remote logout stays local and never forwards query parameters', async t => {
	const tab = browser(t)
	for (const portal of [
		null,
		'https://iam.example.test/logout?next=abc',
		'https://iam.example.test/logout#return',
		'https://iam.example.test/logout-all',
	]) {
		const source = tab()
		await source.sync.logout(async () => portal)
		assert.deepEqual(source.redirects, ['/login?error=portal'])
	}
})

for (const operation of ['logout', 'switchTenant']) {
	for (const source of ['local', 'peer']) {
		test(operation + ' takes precedence over a concurrent ' + source + ' 401', async t => {
			const tab = browser(t)
			const first = tab(),
				second = tab()
			await first.sync[operation](async () => {
				const reporting = source === 'local' ? first : second
				reporting.sync.change('expired')
				assert.deepEqual(first.redirects, [])
				assert.equal(first.sync.check(), false)
				return 'https://iam.example.test/logout'
			})
			assert.deepEqual(first.redirects, [operation === 'logout' ? 'https://iam.example.test/logout' : '/'])
			assert.equal(tab().sync.loginTarget(), operation === 'logout' ? 'login' : '')
		})
	}
}

test('a failed switch still handles a confirmed expiry', async t => {
	const tab = browser(t)
	const first = tab(),
		second = tab()
	await assert.rejects(
		first.sync.switchTenant(async () => {
			first.sync.change('expired')
			throw new Error('expired')
		}),
	)
	assert.deepEqual(first.redirects, ['/login'])
	assert.deepEqual(second.redirects, ['/login'])
})

test('a second tab cannot start SSO while logout is clearing the shared cookies', async t => {
	const tab = browser(t)
	const first = tab(),
		second = tab()
	await first.sync.logout(async () => {
		await assert.rejects(second.sync.login('/api/v1/bff/login'), /另一页/)
		assert.deepEqual(second.redirects, [])
		return 'https://iam.example.test/logout'
	})
	assert.deepEqual(second.redirects, ['/login'])
})

test('an SSO round trip reserves the cookie until the initiating page returns', async t => {
	const tab = browser(t)
	const first = tab(),
		other = tab()
	await first.sync.login('/api/v1/bff/login')
	const send = t.mock.fn()
	await assert.rejects(other.sync.logout(send), /另一页/)
	await assert.rejects(other.sync.switchTenant(send), /另一页/)
	assert.equal(send.mock.callCount(), 0)
	first.win.location.hash = '#sso-success'
	watchIdentity(first.win, '/')
	assert.deepEqual(other.redirects, ['/'])
	await tab().sync.switchTenant(send)
	assert.equal(send.mock.callCount(), 1)
})

test('queued login and old 401 cannot displace a tenant change', async t => {
	const tab = browser(t)
	const first = tab(),
		other = tab()
	let tail = Promise.resolve()
	const locks = {
		request(key, work) {
			tail = tail.then(work)
			return tail
		},
	}
	first.win.navigator = other.win.navigator = { locks }
	const switching = first.sync.switchTenant(async () => {})
	await Promise.all([switching, other.sync.login('/api/v1/bff/login'), other.sync.expire()])
	assert.deepEqual(first.redirects, ['/'])
	assert.deepEqual(other.redirects, ['/'])
	assert.equal(tab().sync.loginTarget(), '')
})

test('a closed login tab cannot leave an indefinite reservation', async t => {
	const tab = browser(t)
	const now = Date.now()
	t.mock.method(Date, 'now', () => now)
	await tab().sync.login('/api/v1/bff/login')
	const other = tab()
	await assert.rejects(
		other.sync.logout(async () => null),
		/另一页/,
	)
	Date.now.mock.mockImplementation(() => now + 300001)
	await other.sync.logout(async () => null)
	assert.deepEqual(other.redirects, ['/login?error=portal'])
})

test('双标签切换后的迟到成功和过期失败都不得恢复或清除新登录', async t => {
	const tab = browser(t),
		a = tab(),
		b = tab()
	const late = Promise.withResolvers()
	const finish = late.promise.then(() => {
		if (b.sync.check()) assert.fail('stale success')
		return b.sync.expire()
	})
	const clear = t.mock.fn()
	b.sync.onLeave(clear)
	a.sync.change('role')
	assert.match(a.storage.get('store-copilot:identity'), /^role:[0-9a-f-]{36}$/)
	const next = tab('#sso-success')
	late.resolve()
	await finish
	assert.equal(clear.mock.callCount(), 1)
	assert.equal(next.sync.check(), true)
	assert.deepEqual(next.redirects, [])
})
