import axios from 'axios'
import { ElMessage } from 'element-plus'

const request = axios.create({
	baseURL: import.meta.env.VITE_API_BASE_URL || '/api',
	timeout: 15000,
})

request.interceptors.request.use(config => {
	const token = localStorage.getItem('accessToken')
	if (token) config.headers.set('Authorization', `Bearer ${token}`)
	return config
})

request.interceptors.response.use(
	response => response,
	error => {
		if (axios.isAxiosError(error)) {
			const status = error.response?.status
			if (status === 401) localStorage.removeItem('accessToken')
			const messages: Record<number, string> = {
				401: '请登录后重试',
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
