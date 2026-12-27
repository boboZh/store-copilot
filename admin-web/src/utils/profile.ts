export interface Profile {
	account_id: string
	tenant_id: string
	membership_id: string
	client_id: string
	display_name: string
	session_ref: string
	context_version: string
	access: 'NONE' | 'BASIC' | 'AUTHORIZED'
	roles: { id: string; name: string; kind: 'ADMIN' | 'PRESET' | 'CUSTOM' }[]
	current_role_id: string | null
	grant_id: string | null
	tenant_scope: boolean
	region_ids: string[]
	stores: {
		id: string
		name: string
		store_code: string
		region_id: string
		status: 'ACTIVE'
		lifecycle_stage: string
		subscription_scenes: string[]
		loss_frequency_alert?: boolean
	}[]
	permissions: string[]
}

function exact(value: object, fields: string) {
	const keys = fields.split(' ')
	return (
		!!value &&
		keys.length === Object.keys(value).length &&
		keys.every(key => Object.prototype.hasOwnProperty.call(value, key))
	)
}
const text = (s: string) => typeof s === 'string' && !!s.trim()
const id = (s: string) => text(s) && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s)
const unique = (values: string[]) => new Set(values).size === values.length

export function parseProfile(p: Profile) {
	if (
		!exact(
			p,
			'account_id tenant_id membership_id client_id display_name session_ref context_version access roles current_role_id grant_id tenant_scope region_ids stores permissions',
		) ||
		![p.account_id, p.tenant_id, p.membership_id].every(id) ||
		!text(p.client_id) ||
		!text(p.display_name) ||
		!text(p.session_ref) ||
		!/^[0-9a-f]{64}$/.test(p.session_ref) ||
		!text(p.context_version) ||
		!/^[1-9]\d*$/.test(p.context_version) ||
		!['NONE', 'BASIC', 'AUTHORIZED'].includes(p.access) ||
		!Array.isArray(p.roles) ||
		p.roles.length > 0 !== (p.access === 'AUTHORIZED') ||
		!p.roles.every(
			r => exact(r, 'id name kind') && id(r.id) && text(r.name) && ['ADMIN', 'CUSTOM', 'PRESET'].includes(r.kind),
		) ||
		!unique(p.roles.map(r => r.id)) ||
		typeof p.tenant_scope !== 'boolean' ||
		!Array.isArray(p.permissions) ||
		!p.permissions.every(text) ||
		!unique(p.permissions) ||
		!Array.isArray(p.region_ids) ||
		!p.region_ids.every(id) ||
		!unique(p.region_ids) ||
		!Array.isArray(p.stores) ||
		!p.stores.every(
			s =>
				s &&
				exact(
					s,
					'id name store_code region_id status lifecycle_stage subscription_scenes' +
						(typeof s.loss_frequency_alert === 'boolean' ? ' loss_frequency_alert' : ''),
				) &&
				id(s.id) &&
				id(s.region_id) &&
				text(s.name) &&
				text(s.store_code) &&
				s.status === 'ACTIVE' &&
				['PREPARING', 'RAMP_UP', 'REGULAR'].includes(s.lifecycle_stage) &&
				Array.isArray(s.subscription_scenes) &&
				unique(s.subscription_scenes) &&
				s.subscription_scenes.every(scene =>
					['FOOD_SAFETY_DISPATCH', 'VERIFY_PENDING', 'OVERDUE_ALERT'].includes(scene),
				),
		) ||
		!unique(p.stores.map(s => s.id))
	)
		throw new Error('会话数据不完整')
	const current = p.roles.find(r => r.id === p.current_role_id)
	if (
		p.current_role_id === null
			? p.grant_id !== null || p.permissions.length || p.region_ids.length || p.stores.length || p.tenant_scope
			: !current || (current.kind === 'ADMIN' ? p.grant_id !== null : !p.grant_id || !id(p.grant_id))
	)
		throw new Error('角色与授权不匹配')
	return p
}

export function sameSession(a: Profile, b: Profile) {
	return (
		a.session_ref === b.session_ref &&
		a.account_id === b.account_id &&
		a.tenant_id === b.tenant_id &&
		a.membership_id === b.membership_id &&
		a.client_id === b.client_id
	)
}

export function sameView(a: Profile, b: Profile) {
	return (
		sameSession(a, b) &&
		a.context_version === b.context_version &&
		a.current_role_id === b.current_role_id &&
		a.grant_id === b.grant_id &&
		a.access === b.access &&
		JSON.stringify(a.permissions) === JSON.stringify(b.permissions) &&
		a.tenant_scope === b.tenant_scope &&
		JSON.stringify(a.region_ids) === JSON.stringify(b.region_ids) &&
		JSON.stringify(a.stores.map(s => s.id)) === JSON.stringify(b.stores.map(s => s.id))
	)
}
