import type { RouteRecordRaw } from 'vue-router'

export default {
	path: '/tag-dict',
	component: () => import('@/layout/index.vue'),
	children: [
		{
			path: '/tag-dict',
			name: 'TagDictionary',
			component: () => import('./index.vue'),
			meta: { title: '标签字典与规则', permission: 'tags:manage' },
		},
	],
} satisfies RouteRecordRaw
