import { createApp } from 'vue'
import App from './App.vue'
import { consumeSwitchNotice, continueInvitation } from './utils/iam'
import { invitationLogin } from './utils/session-sync'
import { ElMessage } from 'element-plus'
import store from './store'
import 'element-plus/dist/index.css'
import './styles/index.scss'

// 清理旧版管理端遗留的凭证，后续认证仅使用 HttpOnly Cookie。
try {
	localStorage.removeItem('accessToken')
	localStorage.removeItem('refreshToken')
} catch {
	// 浏览器可能禁用站点存储。
}

async function bootstrap() {
	const api = import.meta.env.VITE_API_BASE_URL || '/api'
	if (
		await continueInvitation(
			invitationLogin,
			window,
			import.meta.env.BASE_URL,
			api,
			import.meta.env.VITE_PLATFORM_V2 === 'true',
		)
	)
		return
	const switchUnconfirmed = consumeSwitchNotice(window, import.meta.env.BASE_URL)
	const roleChanged = location.search === '?role_changed=1'
	if (roleChanged) history.replaceState(history.state, '', location.pathname)
	const fallback = location.hash === '#sso-success' && location.search === '?tenant_fallback=1'
	if (fallback) history.replaceState(history.state, '', location.pathname + location.hash)
	const { router } = await import('./router')
	createApp(App).use(store).use(router).mount('#app')
	if (roleChanged) ElMessage.warning('角色或授权可能已变化，已刷新，请重新确认后再提交')
	if (fallback) ElMessage.info('上次企业已不可用，已进入其他可用企业')
	if (switchUnconfirmed) ElMessage.warning('切换结果未确认，企业偏好可能已更新，请核对当前企业和登录偏好')
}
void bootstrap()
