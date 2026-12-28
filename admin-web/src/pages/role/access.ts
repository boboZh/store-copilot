import type { Grant, Member, Role, Scope } from '../../api/roles'
import type { Region, Store } from '../../api/organization'
import { ref } from 'vue'
import axios from 'axios'

export function permitted(permissions: string[], row: Role | Grant, op: string) {
	if (!permissions.includes(op) || !row.allowed_operations.includes(op)) return false
	if ('kind' in row) return row.kind === 'CUSTOM' || (row.kind === 'PRESET' && op === 'role.copy')
	return true
}
export function roleName(roles: Role[], id: string, showMissingId = false) {
	const role = roles.find(r => r.id === id)
	if (!role) return showMissingId ? '角色名称不可见 · ' + id : '角色名称不可见'
	return roles.some(r => r.id !== id && r.name === role.name) ? role.name + ' · ' + role.id : role.name
}
export function memberLabel(person: Member) {
	return person.name + ' · ' + person.membership_id
}
export function grantTargets(ids: string[], roles?: Role[]) {
	// Missing role.read leaves the grants response as the only source of eligible IDs.
	if (!roles) return ids
	return ids.filter(id => roles.some(r => r.id === id && r.kind !== 'ADMIN' && r.status === 'ACTIVE'))
}
export function useRolePeople(fetch: (roleId: string) => Promise<Grant[]>) {
	const people = ref<Grant[]>([])
	const loading = ref(false)
	const failed = ref(false)
	let sequence = 0
	async function load(roleId?: string) {
		const request = ++sequence
		people.value = []
		failed.value = false
		loading.value = !!roleId
		if (!roleId) return
		try {
			const result = await fetch(roleId)
			if (request === sequence) people.value = result
		} catch {
			if (request === sequence) failed.value = true
		} finally {
			if (request === sequence) loading.value = false
		}
	}
	return { people, loading, failed, load }
}
export function key(s: Scope) {
	return s.kind === 'TENANT' ? 'T' : s.kind === 'REGION' ? 'R' + s.region_id : 'S' + s.store_id
}
export function decode(id: string): Scope {
	if (id === 'T') return { kind: 'TENANT' }
	if (id.startsWith('R')) return { kind: 'REGION', region_id: id.slice(1) }
	return { kind: 'STORE', store_id: id.slice(1) }
}
export function covered(s: Scope, roots: Scope[], regions: Region[]) {
	return roots.some(
		root =>
			root.kind === 'TENANT' ||
			key(root) === key(s) ||
			(root.kind === 'REGION' &&
				s.kind === 'REGION' &&
				regions
					.find(r => r.id === s.region_id)
					?.path.split('/')
					.includes(root.region_id)),
	)
}
export function regionLabels(regions: Region[]) {
	// Only names in the visible projection can distinguish paths.
	const names = new Map(regions.map(r => [r.id, r.name]))
	const counts = new Map<string, number>()
	const visiblePath = (ids: string[]) => ids.map(id => names.get(id)).join(' / ')
	const segments = regions.map(region => {
		const ids = region.path.split('/').filter(id => names.has(id))
		if (!ids.length) ids.push(region.id)
		const path = visiblePath(ids)
		counts.set(path, (counts.get(path) ?? 0) + 1)
		return { region, ids, path }
	})
	for (const { region, path } of segments) {
		if (counts.get(path) !== 1) names.set(region.id, region.name + ' · ' + region.id)
	}
	const paths = new Map(segments.map(({ region, ids }) => [region.id, visiblePath(ids)]))
	return { names, paths }
}
type ScopeStore = Pick<Store, 'id' | 'name' | 'store_code' | 'region_id' | 'status'>

export function grantRoots(boundary: Scope[], row: Grant, permissions: string[], self: boolean) {
	// Only complete rows approved for replacement can contribute their old scopes.
	if (!permitted(permissions, row, 'grant.update')) return []
	if (self) return row.use_scopes
	// Without region.read, a parent in the boundary cannot reconstruct existing child IDs.
	return [...boundary, ...row.use_scopes]
}

// A disabled old root gives no authority to select its active descendants.
// A missing directory entry alone is not evidence that a root was disabled.
export function activeRoots(roots: Scope[], regions: Region[], stores: ScopeStore[]) {
	const disabled = new Set(regions.filter(r => r.status === 'DISABLED').map(r => r.id))
	return roots.filter(root => {
		if (root.kind === 'TENANT') return true
		if (root.kind === 'REGION') return !disabled.has(root.region_id)
		const store = stores.find(s => s.id === root.store_id)
		return !store || (store.status === 'ACTIVE' && !disabled.has(store.region_id))
	})
}
export function options(roots: Scope[], regions: Region[], stores: ScopeStore[]) {
	const choices: { value: string; label: string }[] = []
	const { paths } = regionLabels(regions)
	if (roots.some(r => r.kind === 'TENANT')) choices.push({ value: 'T', label: '全企业' })
	for (const r of regions) {
		if (r.status === 'ACTIVE' && covered({ kind: 'REGION', region_id: r.id }, roots, regions))
			choices.push({
				value: 'R' + r.id,
				label: '区域 · ' + paths.get(r.id),
			})
	}
	for (const s of stores) {
		if (
			s.status === 'ACTIVE' &&
			regions.find(r => r.id === s.region_id)?.status !== 'DISABLED' &&
			(covered({ kind: 'STORE', store_id: s.id }, roots, regions) ||
				covered({ kind: 'REGION', region_id: s.region_id }, roots, regions))
		)
			choices.push({ value: 'S' + s.id, label: s.name + ' · ' + s.store_code })
	}
	for (const root of roots) {
		const value = key(root)
		if (!choices.some(c => c.value === value))
			choices.push({ value, label: (root.kind === 'REGION' ? '区域' : '门店') + ' · ' + value.slice(1) })
	}
	return choices
}
export function useCommit(done: () => void, reread: () => Promise<void>) {
	const busy = ref(false)
	const error = ref('')
	async function commit(send: () => Promise<unknown>) {
		if (busy.value) return
		busy.value = true
		error.value = ''
		try {
			await send()
			done()
		} catch (e) {
			if (axios.isAxiosError(e)) {
				error.value = e.response?.data?.message || '提交结果未确认，请刷新后核对'
				if ([403, 404, 409].includes(e.response?.status ?? 0)) await reread()
			} else error.value = '提交结果未确认，请刷新后核对'
		} finally {
			busy.value = false
		}
	}
	return { busy, error, commit }
}
