import type { Profile } from '@/utils/profile'
import { contextHeaders } from '@/utils/tenant'
import request from '@/utils/request'
import { organization, type Page } from './organization'
import type { Grant, Member } from './roles'

export interface HistoryRow extends Member {
	access_status: 'ACTIVE' | 'LEAVING' | 'DISABLED'
	removed_at: string | null
}
export interface Remainder {
	store_id: string
	assignee_count: number
	reviewer_count: number
	pending_inspection_count: number
	default_assignee: boolean
	default_reviewer: boolean
	blockers: string[]
}
export interface Departure extends Member {
	departure_id: string | null
	status: 'NONE' | 'OPEN' | 'DONE'
	revision: string
	grants: Omit<Grant, 'allowed_operations'>[]
	stores: Remainder[]
}
interface Receipt {
	id: string
	mode: 'NORMAL' | 'EMERGENCY'
	status: 'OPEN' | 'DONE'
	revision: string
}
export function departures(profile: Profile) {
	const { get } = organization(profile)
	const headers = contextHeaders(profile)
	return {
		history: (keyword: string, cursor?: string) =>
			get<Page<HistoryRow>>('departures', { keyword: keyword || undefined, cursor }),
		preview: (membership_id: string) => get<Departure>('departures', { membership_id }),
		start: (membership_id: string) =>
			request.post<{ data: Receipt }>('/v1/departures', { membership_id }, { headers }),
		complete: (id: string, revision: string) =>
			request.post<{ data: Receipt }>('/v1/departures/' + id + '/complete', undefined, {
				headers: { ...headers, 'If-Match': '"' + revision + '"' },
			}),
	}
}
