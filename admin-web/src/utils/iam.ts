const switchNotice = '?switch_unconfirmed=1'

export function conflictTarget(url: string | undefined, reason: string) {
	// 切企可能已关闭来源，但浏览器尚未换到新 Cookie。重读本人仍冲突时不能再自动回首页。
	if (url === '/v1/bff/session' && reason === 'SESSION_CHANGED') return 'login?error=sso'
	return url === '/v1/bff/switch-tenant' && reason === 'SESSION_CHANGED' ? switchNotice : ''
}

export function consumeSwitchNotice(win: Window, base: string) {
	const { location, history } = win
	if (location.pathname !== base || location.search !== switchNotice || location.hash) return false
	history.replaceState(history.state, '', location.pathname)
	return true
}

export function memberKeyword(input: string) {
	const text = input.trim()
	const compact = text.replace(/\s+/g, '')
	if (!/^\+?\d+$/.test(compact)) return text
	const digits = compact.replace(/^\+86/, '')
	if (!/^(?:\d{11}|\d{4})$/.test(digits)) throw new Error('请输入完整手机号或末四位')
	return digits
}

export interface Tenant {
	tenant_id: string
	tenant_name: string
}
export function parseTenants(
	value: { account_id: string; tenant_id: string; tenants: Tenant[] },
	user: string,
	tenant: string,
) {
	if (
		value?.account_id !== user ||
		value.tenant_id !== tenant ||
		!Array.isArray(value.tenants) ||
		value.tenants.some(row => !row?.tenant_id || !row.tenant_name) ||
		new Set(value.tenants.map(row => row.tenant_id)).size !== value.tenants.length
	)
		throw new Error('账号或企业已变化，请刷新页面')
	return value.tenants
}

export function loginRetrySeconds(error: unknown, until: unknown, now = Date.now()) {
	if (error !== 'limited' && error !== 'service') return 0
	if (typeof until !== 'string' || !/^\d{13}$/.test(until)) return 0
	const seconds = Math.ceil((Number(until) - now) / 1000)
	return seconds > 0 && seconds <= 999_999_999 ? seconds : 0
}

// Run before the router can consume or forward a fragment, even in a signed-in tab.
export async function continueInvitation(
	login: typeof import('./session-sync').invitationLogin,
	win: Window,
	base: string,
	api: string,
	isolated = false,
) {
	const { location, history } = win
	if (!location.hash.startsWith('#invitation_context')) return false
	const match = /^#invitation_context=([\w-]{43})$/.exec(location.hash)
	history.replaceState(history.state, '', location.pathname + location.search)
	try {
		const endpoint = new URL(
			api.replace(/\/$/, '') + (isolated ? '/v2' : '/v1') + '/bff/invitation',
			location.origin,
		)
		if (!match || location.pathname !== base || location.search || endpoint.origin !== location.origin)
			throw new Error()
		await login(win, async () => {
			const response = await win.fetch(endpoint, {
				method: 'POST',
				credentials: 'same-origin',
				redirect: 'error',
				headers: { 'Content-Type': 'application/json', 'X-Invitation-Entry': '1' },
				body: JSON.stringify({ invitation_context: match[1] }),
				signal: AbortSignal.timeout(15000),
			})
			if (!response.ok) throw new Error()
			const result = await response.json()
			const target = new URL((isolated ? result : result.data).authorization_url)
			if (
				(!isolated && result.code !== 0) ||
				target.protocol !== 'https:' ||
				!target.pathname.endsWith('/oauth2/authorize') ||
				target.searchParams.get('invitation_context') !== match[1]
			)
				throw new Error()
			location.replace(target.href)
		})
	} catch {
		location.replace(base + 'login?error=invitation')
	}
	return true
}
