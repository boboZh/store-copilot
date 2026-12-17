import type { RouteRecordRaw } from 'vue-router'
import { hasPermission } from './permission'

export interface MenuItem {
	path: string
	title: string
	children: MenuItem[]
}

// 无标题的路由仅作为布局容器，其子项直接进入当前菜单层级。
export function buildMenu(routes: RouteRecordRaw[], permissions: string[], parentPath = ''): MenuItem[] {
	return routes.flatMap(route => {
		if (route.meta?.hidden || !hasPermission(route.meta?.permission, permissions)) return []
		const path = route.path.startsWith('/') ? route.path : `${parentPath}/${route.path}`
		const fullPath = path.replace(/\/+/g, '/')
		const children = buildMenu(route.children || [], permissions, fullPath)
		if (!route.meta?.title) return children
		// 子项全部不可见时隐藏分组，避免出现没有内容的菜单。
		if (route.children?.length && !children.length) return []
		return [{ path: fullPath, title: route.meta.title, children }]
	})
}
