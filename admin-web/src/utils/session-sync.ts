const key = 'store-copilot:identity'
const pendingKey = key + ':pending'
// Match the five-minute authorization state lifetime at the BFF.
const loginLifetime = 300_000

export class IdentityBusyError extends Error {
	constructor() {
		super('另一页正在登录或切换身份，请完成后重试。若已关闭登录页，请等待登录请求过期（最多 5 分钟）。')
	}
}

type Change = 'login' | 'account' | 'tenant' | 'role' | 'logout' | 'expired'

function portalLogoutUrl(value: string | null) {
	if (!value || /[?#]/.test(value)) return null
	try {
		const url = new URL(value)
		if (url.username || url.password || !url.pathname.endsWith('/logout')) return null
		const local = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
		return url.protocol === 'https:' || local ? url.href : null
	} catch {
		return null
	}
}

function identityLock(win: Window) {
	// Web Locks cover concurrent requests, but a top-level SSO navigation
	// releases its lock. Keep only a random reservation and deadline across it.
	function release(reservation: string) {
		try {
			if (win.localStorage.getItem(pendingKey) === reservation) win.localStorage.removeItem(pendingKey)
		} catch {
			// Storage may be disabled.
		}
	}
	function finishLogin() {
		try {
			const reservation = win.sessionStorage?.getItem(pendingKey)
			if (reservation) {
				release(reservation)
				win.sessionStorage.removeItem(pendingKey)
			}
		} catch {
			// Storage may be disabled.
		}
	}
	function reserve(login: boolean) {
		const deadline = Date.now() + (login ? loginLifetime : 30_000)
		const reservation = deadline + ':' + crypto.randomUUID()
		try {
			const current = win.localStorage.getItem(pendingKey)
			if (current && Number(current.split(':')[0]) > Date.now()) throw new IdentityBusyError()
			if (login) win.sessionStorage.setItem(pendingKey, reservation)
			win.localStorage.setItem(pendingKey, reservation)
		} catch (error) {
			if (error instanceof IdentityBusyError) throw error
		}
		return reservation
	}
	function exclusive(work: () => Promise<void>, failIfBusy = false) {
		const locks = win.navigator?.locks
		if (!locks) return work()
		if (!failIfBusy) return locks.request(key, work)
		return locks.request(key, { ifAvailable: true }, lock => {
			if (!lock) throw new IdentityBusyError()
			return work()
		})
	}
	async function reservedLogin(navigate: () => void | Promise<void>) {
		reserve(true)
		try {
			await navigate()
		} catch (error) {
			finishLogin()
			throw error
		}
	}
	return { exclusive, reservedLogin, finishLogin, reserve, release }
}

// Invitation entry runs before watchIdentity. Do not consume a callback or release a pending login here.
export function invitationLogin(win: Window, navigate: () => Promise<void>) {
	const { exclusive, reservedLogin } = identityLock(win)
	return exclusive(() => reservedLogin(navigate), true)
}

export function watchIdentity(win: Window, base: string) {
	const { exclusive, reservedLogin, finishLogin, reserve, release } = identityLock(win)
	function read() {
		try {
			return win.localStorage.getItem(key)
		} catch {
			return null
		}
	}
	let version = read()
	let leaving = false
	let invalidate: (() => void) | undefined
	let changing = false
	let expiredDuringChange = false
	let channel: BroadcastChannel | undefined
	function loginTarget(event: string) {
		return /^(logout|expired):/.test(event) ? 'login' : ''
	}
	function reload(target = '') {
		if (leaving) return
		leaving = true
		invalidate?.()
		win.location.replace(base + target)
	}
	function check(notice?: string) {
		const current = read() ?? notice
		if (current && current !== version) {
			if (changing && current.startsWith('expired:')) expiredDuringChange = true
			else reload(loginTarget(current))
		}
		return !leaving && !expiredDuringChange
	}
	try {
		channel = new BroadcastChannel(key)
		channel.onmessage = event => check(event.data)
	} catch {
		// Storage events still work without BroadcastChannel.
	}
	win.addEventListener('storage', event => {
		if (event.key === key || event.key === null) check()
	})
	win.addEventListener('pageshow', () => check())
	win.document.addEventListener('visibilitychange', () => {
		if (!win.document.hidden) check()
	})
	function publish(change: Change) {
		version = change + ':' + crypto.randomUUID()
		try {
			win.localStorage.setItem(key, version)
		} catch {
			// Storage can be disabled by browser policy.
		}
		channel?.postMessage(version)
	}
	function change(event: Change) {
		if (event === 'expired' && changing) {
			expiredDuringChange = true
			return
		}
		if (!check()) return
		publish(event)
		reload(loginTarget(version || ''))
	}
	function transition(event: 'logout' | 'tenant', send: () => Promise<string | null | void>) {
		return exclusive(async () => {
			if (changing || !check()) return
			const reservation = reserve(false)
			changing = true
			let portal
			try {
				portal = await send()
			} catch (error) {
				changing = false
				if (expiredDuringChange) {
					expiredDuringChange = false
					change('expired')
				}
				throw error
			} finally {
				release(reservation)
			}
			// The old session can disappear before the successful response arrives.
			// Only that expiry is superseded. A newer login still wins.
			check()
			changing = false
			expiredDuringChange = false
			if (leaving) return
			publish(event)
			if (event === 'tenant') return reload()
			const target = portalLogoutUrl(portal || null)
			if (target) {
				leaving = true
				invalidate?.()
				win.location.replace(target)
			} else reload('login?error=portal')
		})
	}
	// Returning from IAM (including Back or a rejected login) ends this tab's reservation.
	finishLogin()
	win.addEventListener('pageshow', event => {
		if (event.persisted) finishLogin()
	})
	// The callback is already a full navigation. Consume its marker before routing.
	if (win.location.pathname === base && win.location.hash === '#sso-success') {
		win.history.replaceState(win.history.state, '', win.location.pathname + win.location.search)
		publish('login')
	}
	return {
		onLeave(cb: () => void) {
			invalidate = cb
		},
		check,
		reload,
		loginTarget: () => loginTarget(version || ''),
		login(url: string) {
			return exclusive(async () => {
				if (!check() || changing) return
				await reservedLogin(() => win.location.assign(url))
			})
		},
		logout: (send: () => Promise<string | null>) => transition('logout', send),
		switchTenant: (send: () => Promise<void>) => transition('tenant', send),
		expire: () => exclusive(async () => change('expired')),
		change,
	}
}
