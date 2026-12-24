import type { RouteRecordRaw } from 'vue-router'

const route: RouteRecordRaw = {
	path: '/',
	name: 'Root',
	component: () => import('@/layout/index.vue'),
	redirect: '/home',

	children: [
		{
			path: 'home',
			name: 'Home',
			component: () => import('@/pages/home/index.vue'),
			meta: { title: '工作台', permission: 'home:view', padding: 12 },
		},
	],
}

export default route
