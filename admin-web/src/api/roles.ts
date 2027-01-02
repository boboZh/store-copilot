import type { Profile } from '@/utils/profile'
import { contextHeaders } from '@/utils/tenant'
import request from '@/utils/request'
import { organization, type Page, type Status } from './organization'
import { legacyOrganization } from './legacy-organization'

export interface Permission {
	code: string
	name: string
	module: string
	clients: ('WEB' | 'WECHAT_MINI' | 'SERVER')[]
	scope_kind: string
	configurable: boolean
}
export interface Catalog {
	items: Permission[]
	grantable_permissions: string[]
}
export interface Role {
	id: string
	name: string
	kind: 'ADMIN' | 'PRESET' | 'CUSTOM'
	revision: string
	status: Status
	allowed_operations: string[]
}
export interface Delegation {
	assignable_role_ids: string[]
	manageable_role_ids: string[]
	grantable_permissions: string[]
}
export interface Detail extends Role {
	permissions: string[]
	delegation: Delegation | null
}
export type Scope = { kind: 'TENANT' } | { kind: 'REGION'; region_id: string } | { kind: 'STORE'; store_id: string }
export interface Member {
	membership_id: string
	name: string
}
export interface Grant extends Member {
	id: string
	revision: string
	role_id: string
	use_scopes: Scope[]
	assign_scopes: Scope[]
	allowed_operations: string[]
}
export interface Grants extends Page<Grant> {
	assign_scopes: Scope[]
	assignable_role_ids: string[]
}

export function management(profile: Profile) {
	const headers = contextHeaders(profile)
	const { get, all } = organization(profile)
	const { regions, stores } = legacyOrganization(profile)
	function send(
		method: 'post' | 'put' | 'patch' | 'delete',
		path: string,
		data?: object,
		row?: { revision: string },
	) {
		return request({
			url: '/v1/' + path,
			method,
			data,
			headers: {
				...headers,
				...(method === 'post' && { 'Idempotency-Key': crypto.randomUUID() }),
				...(row && { 'If-Match': '"' + row.revision + '"' }),
			},
		})
	}
	return {
		regions,
		stores,
		catalog: () => get<Catalog>('permissions'),
		roles: () => get<Role[]>('roles'),
		detail: (role: Role) => get<Detail>('roles/' + role.id),
		create: (name: string, permissions: string[], source?: Role) =>
			send('post', source ? 'roles/' + source.id + '/copy' : 'roles', { name, permissions }, source),
		patch: (role: Role, data: { name: string } | { status: Status }) =>
			send('patch', 'roles/' + role.id, data, role),
		remove: (role: Role) => send('delete', 'roles/' + role.id, undefined, role),
		permissions: (role: Role, permissions: string[]) =>
			send('put', 'roles/' + role.id + '/permissions', { permissions }, role),
		delegate: (role: Role, data: Delegation) => send('put', 'roles/' + role.id + '/delegation', data, role),
		members: (keyword: string, cursor?: string) =>
			get<Page<Member>>('members', { keyword: keyword.trim() || undefined, cursor }),
		grants: (cursor?: string) => get<Grants>('grants', { cursor }),
		associated: (filter: { role_id: string } | { store_id: string } | { membership_id: string }) =>
			all<Grant>('grants', filter),
		grant: (
			member: Member,
			role_id: string,
			scopes: Pick<Grant, 'use_scopes' | 'assign_scopes'> | Pick<Grant, 'use_scopes'>,
		) => send('post', 'grants', { membership_id: member.membership_id, role_id, ...scopes }),
		update: (row: Grant, scopes: { use_scopes: Scope[]; assign_scopes?: Scope[] }) =>
			send('put', 'grants/' + row.id, scopes, row),
		revoke: (row: Grant) => send('delete', 'grants/' + row.id, undefined, row),
	}
}
