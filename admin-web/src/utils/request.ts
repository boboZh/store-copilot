import { identity } from './identity'
import axios from 'axios'
import { ElMessage } from 'element-plus'

const request = axios.create({
	baseURL: import.meta.env.VITE_API_BASE_URL || '/api',
	timeout: 15000,
	withCredentials: true,
})

export const loginUrl = request.getUri({ url: '/v1/bff/login' })
let onUnauthorized: () => void
export function handleUnauthorized(handler: () => void) {
	onUnauthorized = handler
}

request.interceptors.response.use(
	response => response,
	error => {
		if (axios.isAxiosError(error)) {
			if (axios.isCancel(error) || error.config?.signal?.aborted || identity.loginTarget())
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
			if (error.config?.url === '/v1/bff/logout') return Promise.reject(error)
			if (
				status === 409 &&
				['TENANT_MISMATCH', 'SESSION_CHANGED'].includes(error.response?.data?.details?.reason)
			) {
				identity.reload()
				return Promise.reject(error)
			}
			const messages: Record<number, string> = {
				403: '暂无操作权限',
				409: '数据已变化，请重新核对后提交',
			}
			ElMessage.error((status && messages[status]) || '请求失败，请稍后重试')
		}
		return Promise.reject(error)
	},
)

// 保留 Axios 原生响应；具体后端的 code、data、分页字段由 API 模块适配。
export default request
