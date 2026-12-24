import type { RouteRecordRaw } from 'vue-router'
export default {
	path: '/member',
	component: () => import('@/layout/index.vue'),
	children: [
		{
			path: '/member',
			name: 'Members',
			component: () => import('./index.vue'),
			meta: { title: '人员与角色', permission: 'member:manage' },
		},
		{
			path: 'handover',
			name: 'Handover',
			component: () => import('./Handover.vue'),
			meta: { title: '工作交接', permission: 'work:handover' },
		},
	],
} satisfies RouteRecordRaw
