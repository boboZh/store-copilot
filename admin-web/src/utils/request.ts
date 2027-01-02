import { identity } from './identity'
import { conflictTarget } from './iam'
import axios from 'axios'
import { ElMessage } from 'element-plus'

const request = axios.create({
	baseURL: import.meta.env.VITE_API_BASE_URL || '/api',
	timeout: 15000,
	withCredentials: true,
})

const delays = new Map<string, number>()
request.interceptors.request.use(config => {
	if ((delays.get(config.url || '') ?? 0) > Date.now()) {
		ElMessage.warning('请求过于频繁，请稍后重试')
		throw new Error('请稍后重试')
	}
	return config
})
const version = import.meta.env.VITE_PLATFORM_V2 === 'true' ? '/v2' : '/v1'
export const loginUrl = request.getUri({ url: version + '/bff/login' })
let onUnauthorized: () => void
export function handleUnauthorized(handler: () => void) {
	onUnauthorized = handler
}

request.interceptors.response.use(
	response => response,
	error => {
		if (axios.isAxiosError(error)) {
			if (axios.isCancel(error) || error.config?.signal?.aborted || !identity.check() || identity.loginTarget())
				return Promise.reject(error)
			const status = error.response?.status
			if (status === 401) {
				onUnauthorized?.()
				return Promise.reject(error)
			}
			if (status === 403 && error.response?.data?.details?.reason === 'CSRF_MISMATCH') {
				identity.reload()
				return Promise.reject(error)
			}
			if (error.config?.url === version + '/bff/logout') return Promise.reject(error)
			const reason = error.response?.data?.details?.reason ?? error.response?.data?.code
			if (status === 409 && reason === 'ROLE_CONTEXT_CHANGED') {
				identity.reload('?role_changed=1')
				return Promise.reject(error)
			}
			if (reason === 'SWITCH_UNCONFIRMED') {
				identity.reload('?switch_unconfirmed=1')
				return Promise.reject(error)
			}
			if (
				status === 403 &&
				[
					'PRODUCT_NOT_SUBSCRIBED',
					'LOCAL_USER_NOT_AUTHORIZED',
					'NOT_PRODUCT_ADMIN',
					'PERMISSION_DENIED',
				].includes(reason) &&
				error.config?.url !== version + '/bff/session' &&
				error.config?.url !== version + '/bff/switch-tenant'
			) {
				identity.reload('login?error=denied')
				return Promise.reject(error)
			}
			if (status === 409 && ['TENANT_MISMATCH', 'SESSION_CHANGED'].includes(reason)) {
				identity.reload(conflictTarget(error.config?.url?.replace('/v2/', '/v1/'), reason))
				return Promise.reject(error)
			}
			const after = Number(error.response?.headers['retry-after'])
			if ((status === 429 || status === 503) && Number.isSafeInteger(after) && after > 0)
				delays.set(error.config?.url || '', Date.now() + after * 1000)
			const reasons: Record<string, string> = {
				NO_AVAILABLE_TENANT: '暂无可用企业，请联系管理员',
				PRODUCT_NOT_SUBSCRIBED: '当前企业订阅不可用，请联系管理员',
				LOCAL_USER_NOT_AUTHORIZED: '请联系管理员分配业务权限',
				ACCESS_DENIED: '无权访问该企业或功能',
				AUTH_STATE_UNAVAILABLE: '授权状态暂不可用，请稍后重试',
				RATE_LIMITED: '请求频繁，请稍后重试',
				SWITCH_UNCONFIRMED: '未确认本站切换结果，请刷新并重新核对企业',
			}
			const messages: Record<number, string> = {
				403: '暂无操作权限',
				409: '数据已变化，请重新核对后提交',
			}
			ElMessage.error(reasons[reason] || (status && messages[status]) || '请求失败，请稍后重试')
		}
		return Promise.reject(error)
	},
)

// 保留 Axios 原生响应；具体后端的 code、data、分页字段由 API 模块适配。
export default request
