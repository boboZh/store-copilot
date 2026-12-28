import type { RouteRecordRaw } from 'vue-router'
export default {
	path: '/member/handover',
	component: () => import('@/layout/index.vue'),
	children: [
		{
			path: '',
			name: 'Handover',
			component: () => import('./Handover.vue'),
			meta: { title: '工作交接', hidden: true },
		},
	],
} satisfies RouteRecordRaw
