import axios from 'axios'
import { ref, onMounted, shallowRef } from 'vue'
import request from '@/utils/request'

export const roles = { PART_TIME: '兼职店员', STAFF: '店员', MANAGER: '店长', SUPERVISOR: '督导', DIRECTOR: '执行总监' }
export const stages = { PREPARING: '筹备期', RAMP_UP: '开业爬坡期', REGULAR: '常规运营期' }
export type Status = 'ACTIVE' | 'DISABLED'
export interface Region {
	id: string
	name: string
	parent_id: string | null
	path: string
	sort_order: number
	status: Status
}
export interface Store {
	id: string
	name: string
	store_code: string
	region_id: string
	lifecycle_stage: keyof typeof stages
	status: Status
}
export interface Binding {
	id: string
	user_id: string
	user_name_snapshot: string
	store_id: string
	role_code: keyof typeof roles
	status: Status
}
export interface Scope {
	id: string
	user_id: string
	scope_id: string
	scope_type: 'REGION' | 'STORE'
}
export interface Member {
	user_id: string
	name: string
}
export interface Person {
	userId: string
	name: string
}
export interface WorkRow extends Person {
	storeId: string
	storeName: string
	roles: Binding['role_code'][]
	assigneeCount: number
	reviewerCount: number
	pendingInspectionCount: number
}
export interface Preview {
	count: number
	options: Person[]
	version: string
}
export type Kind = 'ASSIGNEE' | 'REVIEWER' | 'PENDING_INSPECTION'
export const pending = (row: WorkRow) => row.assigneeCount + row.reviewerCount + row.pendingInspectionCount
export const unbound = (row: WorkRow) => !row.roles.length && pending(row) > 0
export function reason(e: unknown) {
	return axios.isAxiosError(e) && typeof e.response?.data?.message === 'string'
		? e.response.data.message
		: '操作未完成，请稍后重试'
}
async function get<T>(path: string, params?: object): Promise<T> {
	return (await request.get<{ data: T }>('/v1/' + path, { params })).data.data
}
interface Page<T> {
	items: T[]
	next_cursor: string | null
}
async function all<T>(path: string) {
	const result: T[] = []
	let cursor: string | null = null
	do {
		const page: Page<T> = await get(path, { limit: 100, cursor: cursor || undefined })
		result.push(...page.items)
		cursor = page.next_cursor
	} while (cursor)
	return result
}
export const api = {
	regions: () => all<Region>('regions'),
	stores: () => all<Store>('stores'),
	bindings: () => all<Binding>('user-store-roles'),
	scopes: () => all<Scope>('supervisor-scopes'),
	members: (keyword: string, cursor?: string) => get<Page<Member>>('members', { keyword, cursor, limit: 20 }),
	work: async (pendingOnly = false) => (await get<{ items: WorkRow[] }>('work/members', { pendingOnly })).items,
	preview: (storeId: string, source: string, kind: Kind) => get<Preview>('work/handover', { storeId, source, kind }),
	transfer: async (data: { storeId: string; source: string; kind: Kind; target: string; version: string }) =>
		(await request.post<{ data: { transferred: number } }>('/v1/work/handover', data)).data.data,
	enabledTags: async () =>
		(await get<{ items: { status: string }[] }[]>('tags')).reduce(
			(total, group) => total + group.items.filter(tag => tag.status === 'ENABLED').length,
			0,
		),
	grantScope: (grant: Omit<Scope, 'id'>) => request.post('/v1/supervisor-scopes', grant),
	save: (resource: 'regions' | 'stores' | 'user-store-roles', data: object, id?: string) =>
		id ? request.patch('/v1/' + resource + '/' + id, data) : request.post('/v1/' + resource, data),
	setStatus: (resource: 'regions' | 'stores', id: string, status: Status) =>
		request.patch('/v1/' + resource + '/' + id + '/status', { status }),
	moveStore: (id: string, region_id: string) => request.patch('/v1/stores/' + id + '/region', { region_id }),
	remove: (resource: 'regions' | 'supervisor-scopes', id: string) => request.delete('/v1/' + resource + '/' + id),
}
export function useList<T>(fetch: () => Promise<T>, initial: T) {
	const data = shallowRef<T>(initial)
	const loading = ref(false)
	const error = ref('')
	async function reload() {
		if (loading.value) return
		loading.value = true
		error.value = ''
		try {
			data.value = await fetch()
		} catch (e) {
			error.value = reason(e)
			data.value = initial
		} finally {
			loading.value = false
		}
	}
	onMounted(reload)
	return { data, error, loading, reload }
}
