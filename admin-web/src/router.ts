import { identity } from '@/utils/identity'
import { createSessionGuard } from '@/utils/session-navigation'
import request, { handleUnauthorized } from '@/utils/request'
import { createRouter, createWebHistory } from 'vue-router'
import type { RouteRecordRaw } from 'vue-router'
import pinia from '@/store'
import userModule from '@/store/user.module'
import { bindTenant } from '@/utils/tenant'
import { managementEntries, available } from './utils/entries'
import { hasPermission } from '@/utils/permission'

// 旧角色维护页仅在对照构建中引入，V2 产物不打包它的路由与写接口。
const modules = import.meta.glob<{ default: RouteRecordRaw }>(
	['./pages/**/*.route.ts', '!./pages/role/index.route.ts'],
	{ eager: true },
)
const routes = Object.values(modules).map(module => module.default)
if (import.meta.env.VITE_PLATFORM_V2 !== 'true') {
	const legacy = import.meta.glob<{ default: RouteRecordRaw }>('./pages/role/index.route.ts', { eager: true })
	routes.push(...Object.values(legacy).map(module => module.default))
}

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
identity.onLeave(() => {
	user.$reset()
	document.getElementById('app')?.setAttribute('hidden', '')
})
bindTenant(
	request,
	() => user.profile,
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
	const entry = managementEntries.find(e => e.path === to.matched[to.matched.length - 1]?.path)
	if (entry && !available(entry, user.permissions, user.profile?.tenant_scope)) return '/403'
	if (
		to.path === '/member' &&
		'departure' in to.query &&
		(!user.profile?.tenant_scope || !user.permissions.includes('departure.preview'))
	)
		return '/403'
	if (!to.matched.every(route => hasPermission(route.meta.permission, user.permissions))) return '/403'
})

router.afterEach((to, _from, failure) => {
	if (failure) return
	const title = import.meta.env.VITE_APP_TITLE || 'Store Copilot'
	document.title = to.meta.title ? `${to.meta.title} - ${title}` : title
})

export { router, routes }

// Use the same cancellation sequence as navigation. A restored tab may have missed broadcasts.
async function revalidate() {
	if (document.hidden || !user.profile || user.selecting || !identity.check()) return
	const decision = await restoreSession(router.currentRoute.value.path)
	if (decision !== true && decision !== false) await router.replace(decision)
}
window.addEventListener('focus', revalidate)
window.addEventListener('pageshow', event => {
	if (event.persisted) void revalidate()
})
document.addEventListener('visibilitychange', revalidate)
