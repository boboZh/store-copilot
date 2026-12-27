import { defineStore } from 'pinia'
import { identity } from '@/utils/identity'
import request from '@/utils/request'

import { parseProfile, sameView, sameSession, type Profile } from '@/utils/profile'
import { contextHeaders } from '@/utils/tenant'

export default defineStore('User', {
	state: () => ({
		isCollapse: false,
		profile: null as Profile | null,
		csrfToken: '',
		selecting: false,
		syncId: 0,
	}),
	getters: {
		userId: state => state.profile?.account_id ?? '',
		tenantId: state => state.profile?.tenant_id ?? '',
		permissions: state => state.profile?.permissions ?? [],
	},
	actions: {
		changeCollapse() {
			this.isCollapse = !this.isCollapse
		},
		async restore(signal: AbortSignal) {
			const sync = ++this.syncId
			const response = await request.get<{ data: Profile }>('/v1/bff/session', { signal })
			if (signal.aborted || !identity.check() || sync !== this.syncId || this.selecting) return false
			const csrfToken = response.headers['x-csrf-token']
			if (typeof csrfToken !== 'string' || !csrfToken) throw new Error('缺少会话校验信息')
			const profile = parseProfile(response.data.data)
			// All open forms belong to one document. Replace the document on any view change.
			if (this.profile && (!sameView(this.profile, profile) || this.csrfToken !== csrfToken)) return false
			this.$patch({ csrfToken, profile })
			return true
		},
		async selectRole(role_id: string) {
			const p = this.profile
			if (!p || this.selecting || p.current_role_id === role_id || !p.roles.some(r => r.id === role_id)) return
			this.selecting = true
			this.syncId++
			try {
				const result = await request.put<{ data: Profile }>(
					'/v1/me/role',
					{ role_id },
					{ headers: contextHeaders(p) },
				)
				const next = parseProfile(result.data.data)
				if (
					!sameSession(p, next) ||
					next.current_role_id !== role_id ||
					BigInt(next.context_version) !== BigInt(p.context_version) + 1n
				)
					throw new Error('未确认当前角色')
				identity.change('role')
			} catch {
				// A lost response may already have committed. Never retry the write.
				if (identity.check()) identity.reload('?role_changed=1')
			} finally {
				this.selecting = false
			}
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
