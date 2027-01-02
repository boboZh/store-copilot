import type { RouteRecordRaw } from 'vue-router'
export default {
	path: '/member',
	component: () => import('@/layout/index.vue'),
	children: [
		{
			path: '',
			name: 'Members',
			component:
				import.meta.env.VITE_PLATFORM_V2 === 'true'
					? () => import('./DeparturePage.vue')
					: () => import('./index.vue'),
			meta: { hidden: true, title: import.meta.env.VITE_PLATFORM_V2 === 'true' ? '离职交接' : '人员与角色' },
		},
	],
} satisfies RouteRecordRaw
