import type { WorkRow } from '@/pages/home/dashboard'
export type Kind = 'ASSIGNEE' | 'REVIEWER' | 'PENDING_INSPECTION'
export type Preview = { count: number; options: { membershipId: string; name: string }[]; version: string }
type Handover = { sourceMembershipId: string; storeId: string; kind: Kind; targetMembershipId: string; version: string }
import axios from 'axios'
import { ref, onMounted, shallowRef } from 'vue'
import request from '@/utils/request'

import type { Profile } from '@/utils/profile'
import { contextHeaders } from '@/utils/tenant'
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
export function reason(e: unknown) {
	return axios.isAxiosError(e) && typeof e.response?.data?.message === 'string'
		? e.response.data.message
		: '操作未完成，请稍后重试'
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

export interface Page<T> {
	items: T[]
	next_cursor: string | null
}
export function organization(profile: Profile) {
	const headers = contextHeaders(profile)
	async function get<T>(path: string, params?: object) {
		return (await request.get<{ data: T }>('/v1/' + path, { headers, params })).data.data
	}
	async function all<T>(path: string, params: object = {}) {
		const rows: T[] = []
		let cursor: string | null = null
		do {
			const page: Page<T> = await get(path, { ...params, limit: 100, cursor: cursor || undefined })
			rows.push(...page.items)
			cursor = page.next_cursor
		} while (cursor)
		return rows
	}
	return {
		work: async (keyword?: string) => (await get<{ items: WorkRow[] }>('work/members', { keyword })).items,
		preview: (storeId: string, sourceMembershipId: string, kind: Kind) =>
			get<Preview>('work/handover', { storeId, sourceMembershipId, kind }),
		transfer: async (data: Handover) =>
			(await request.post<{ data: { transferred: number } }>('/v1/work/handover', data, { headers })).data.data,
		get,
		all,
		save: (resource: 'regions' | 'stores', data: object, id?: string) =>
			id
				? request.patch('/v1/' + resource + '/' + id, data, { headers })
				: request.post('/v1/' + resource, data, { headers }),
		setStatus: (resource: 'regions' | 'stores', id: string, status: Status) =>
			request.patch('/v1/' + resource + '/' + id + '/status', { status }, { headers }),
		saveDefaults: (
			id: string,
			revision: string,
			data: { assignee_membership_id: string | null; reviewer_membership_id: string | null },
		) =>
			request.put('/v1/stores/' + id + '/defaults', data, {
				headers: { ...headers, 'If-Match': '"' + revision + '"' },
			}),
		moveStore: (id: string, region_id: string) =>
			request.patch('/v1/stores/' + id + '/region', { region_id }, { headers }),
		removeRegion: (id: string) => request.delete('/v1/regions/' + id, { headers }),
		regions: () => all<Region>('regions'),
		stores: () => all<Store>('stores'),
	}
}
