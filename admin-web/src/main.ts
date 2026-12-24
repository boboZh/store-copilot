import { createApp } from 'vue'
import App from './App.vue'
import { router } from './router'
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

createApp(App).use(store).use(router).mount('#app')
