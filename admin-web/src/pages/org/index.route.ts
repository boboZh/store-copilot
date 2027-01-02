import type { RouteRecordRaw } from 'vue-router'
export default {
	path: '/org',
	component: () => import('@/layout/index.vue'),
	children: [
		{
			path: '/org',
			name: 'Organization',
			component:
				import.meta.env.VITE_PLATFORM_V2 === 'true'
					? () => import('./StoreDefaults.vue')
					: () => import('./index.vue'),
			meta: { title: import.meta.env.VITE_PLATFORM_V2 === 'true' ? '门店默认人' : '组织与门店', hidden: true },
		},
	],
} satisfies RouteRecordRaw
