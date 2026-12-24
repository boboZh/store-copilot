import { defineStore } from 'pinia'
import { identity } from '@/utils/identity'
import request from '@/utils/request'

interface Session {
	user_id: string
	tenant_id: string
	permissions: string[]
}

export default defineStore('User', {
	state: () => ({
		isCollapse: false,
		tenantId: '',
		csrfToken: '',
		userId: '',
		permissions: [] as string[],
	}),
	actions: {
		changeCollapse() {
			this.isCollapse = !this.isCollapse
		},
		async restore(signal: AbortSignal) {
			const response = await request.get<{ data: Session }>('/v1/bff/session', { signal })
			if (signal.aborted) return false
			const csrfToken = response.headers['x-csrf-token']
			if (typeof csrfToken !== 'string' || !csrfToken) throw new Error('缺少会话校验信息')
			const { user_id, tenant_id, permissions } = response.data.data
			if (!user_id || !tenant_id || !Array.isArray(permissions)) throw new Error('会话数据不完整')
			// A route guard can run while a previous page still owns an unsaved form.
			if (!identity.check() || (this.tenantId && (this.tenantId !== tenant_id || this.userId !== user_id)))
				return false
			this.$patch({ csrfToken, userId: user_id, tenantId: tenant_id, permissions })
			return true
		},
		async switchTenant(tenant_id: string) {
			if (tenant_id === this.tenantId) return
			await identity.switchTenant(async () => {
				await request.post('/v1/bff/switch-tenant', { tenant_id })
			})
			this.$reset()
		},
		async logout() {
			await identity.logout(async () => {
				const response = await request.post<{ data: { revoked: boolean; portal_logout_url: string | null } }>(
					'/v1/bff/logout',
					undefined,
					// Allow for the expired-AT response, single-flight refresh and final logout.
					{ timeout: 25000 },
				)
				return response.data.data.revoked ? response.data.data.portal_logout_url : null
			})
			this.$reset()
		},
	},
})
