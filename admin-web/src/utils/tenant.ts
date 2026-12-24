import type { AxiosInstance } from 'axios'

export function bindTenant(
	client: AxiosInstance,
	currentTenant: () => string,
	currentUser: () => string,
	check: () => boolean,
	csrf: () => string,
) {
	client.interceptors.request.use(config => {
		if (!check()) throw new Error('身份已更改')
		// Login and session management must work before a page has a tenant.
		if (!config.url?.startsWith('/v1/bff/')) {
			const tenantId = currentTenant()
			const userId = currentUser()
			if (!tenantId || !userId) throw new Error('尚未加载租户信息，请刷新页面')
			config.headers.set('X-Expected-User-Id', userId)
			config.headers.set('X-Expected-Tenant-Id', tenantId)
		}
		if (!['get', 'head', 'options'].includes(config.method || 'get')) {
			const token = csrf()
			if (!token) throw new Error('缺少会话校验信息，请刷新页面')
			config.headers.set('X-CSRF-Token', token)
		}
		return config
	})
}
