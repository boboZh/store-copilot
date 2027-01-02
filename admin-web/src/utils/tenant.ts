import type { AxiosInstance } from 'axios'
import type { Profile } from './profile'

// 写表单和分页在打开时捕获。拦截器不能用后来读到的版本替换。
export function contextHeaders(p: Pick<Profile, 'session_ref' | 'context_version'>) {
	return { 'X-Session-Ref': p.session_ref, 'X-Context-Version': p.context_version }
}

export function bindTenant(
	client: AxiosInstance,
	current: () => Profile | null,
	check: () => boolean,
	csrf: () => string,
) {
	client.interceptors.request.use(config => {
		if (!check()) throw new Error('身份已更改')
		const write = !['get', 'head', 'options'].includes(config.method || 'get')
		if (!/^\/v[12]\/bff\//.test(config.url ?? '')) {
			const profile = current()
			if (!profile) throw new Error('尚未加载租户信息，请刷新页面')
			config.headers.set('X-Expected-User-Id', profile.account_id)
			config.headers.set('X-Expected-Tenant-Id', profile.tenant_id)
			const headers = contextHeaders(profile)
			for (const [key, value] of Object.entries(headers)) {
				if (!write && !config.headers.has(key)) config.headers.set(key, value)
				if (config.headers.get(key) !== value) throw new Error('角色已变化，请刷新后重新确认')
			}
		}
		if (write) {
			const token = csrf()
			if (!token) throw new Error('缺少会话校验信息，请刷新页面')
			config.headers.set('X-CSRF-Token', token)
		}
		return config
	})
	client.interceptors.response.use(response => {
		if (!check()) throw new Error('身份已更改')
		const { url, headers } = response.config
		if (!/^\/v[12]\/bff\//.test(url ?? '')) {
			const p = current()
			const ref = headers.get('X-Session-Ref')
			const version = headers.get('X-Context-Version')
			if (
				!p ||
				ref !== p.session_ref ||
				version !== p.context_version ||
				response.headers['x-session-ref'] !== ref ||
				response.headers['x-context-version'] !==
					(url === '/v2/me/context'
						? response.data?.context_version
						: url === '/v1/me/role'
							? response.data?.data?.context_version
							: version)
			)
				throw new Error('角色已变化，请刷新后重新确认')
		}
		return response
	})
}
