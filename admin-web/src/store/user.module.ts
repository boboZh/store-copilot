import { defineStore } from 'pinia'

export default defineStore('User', {
	state: () => ({
		isCollapse: false,
		permissions: [] as string[],
	}),
	actions: {
		changeCollapse() {
			this.isCollapse = !this.isCollapse
		},
		// 新后台完成身份验证后，用服务端返回的权限填充。
		setPermissions(permissions: string[]) {
			this.permissions = permissions
		},
	},
})
