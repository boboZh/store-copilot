import 'vue-router'

declare module 'vue-router' {
	interface RouteMeta {
		title?: string
		hidden?: boolean
		keepAlive?: boolean
		padding?: number
		activeMenu?: string
		permission?: string | string[]
	}
}
