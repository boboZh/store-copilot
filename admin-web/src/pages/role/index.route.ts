import type { RouteRecordRaw } from 'vue-router'
export default {
	path: '/roles',
	component: () => import('@/layout/index.vue'),
	children: [
		{
			path: '',
			name: 'Roles',
			component: () => import('./index.vue'),
			meta: { hidden: true, title: '角色权限管理' },
		},
	],
} satisfies RouteRecordRaw
