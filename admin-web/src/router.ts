import { identity } from '@/utils/identity'
import { createSessionGuard } from '@/utils/session-navigation'
import request, { handleUnauthorized } from '@/utils/request'
import { createRouter, createWebHistory } from 'vue-router'
import type { RouteRecordRaw } from 'vue-router'
import pinia from '@/store'
import userModule from '@/store/user.module'
import { bindTenant } from '@/utils/tenant'
import { hasPermission } from '@/utils/permission'

const modules = import.meta.glob<{ default: RouteRecordRaw }>('./pages/**/*.route.ts', { eager: true })
const routes = Object.values(modules).map(module => module.default)

const router = createRouter({
	history: createWebHistory(import.meta.env.BASE_URL),
	routes: [
		...routes,
		{ path: '/login', component: () => import('@/pages/login/index.vue'), meta: { title: '统一登录' } },
		{
			path: '/403',
			component: () => import('@/pages/not-found/index.vue'),
			props: { message: '暂无访问权限' },
			meta: { title: '暂无权限' },
		},
		{
			path: '/404',
			component: () => import('@/pages/not-found/index.vue'),
			meta: { title: '页面不存在' },
		},
		{ path: '/:pathMatch(.*)*', redirect: '/404' },
	],
})

const user = userModule(pinia)
bindTenant(
	request,
	() => user.tenantId,
	() => user.userId,
	identity.check,
	() => user.csrfToken,
)
handleUnauthorized(() => {
	if (user.userId) void identity.expire()
})

const restoreSession = createSessionGuard(user, identity, router)
router.beforeEach(async to => {
	const decision = await restoreSession(to.path)
	if (decision !== true) return decision
	if (!to.matched.every(route => hasPermission(route.meta.permission, user.permissions))) return '/403'
})

router.afterEach((to, _from, failure) => {
	if (failure) return
	const title = import.meta.env.VITE_APP_TITLE || 'Store Copilot'
	document.title = to.meta.title ? `${to.meta.title} - ${title}` : title
})

export { router, routes }
