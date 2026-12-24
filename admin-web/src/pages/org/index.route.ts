import type { RouteRecordRaw } from 'vue-router'
export default {
	path: '/org',
	component: () => import('@/layout/index.vue'),
	children: [
		{
			path: '/org',
			name: 'Organization',
			component: () => import('./index.vue'),
			meta: { title: '组织与门店', permission: 'organization:manage' },
		},
	],
} satisfies RouteRecordRaw
