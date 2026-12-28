import { contextHeaders } from '@/utils/tenant'
import userModule from '@/store/user.module'
import { tagAccess } from '@/utils/tag-access'
import axios from 'axios'
import request from '@/utils/request'

export type Stream = 'A' | 'B'
export interface TagInput {
	counts_as_loss?: boolean
	name: string
	prompt_hint: string | null
	sort_order: number
	status: 'ENABLED' | 'DISABLED'
}
export interface Tag extends TagInput {
	id: string
	category_id: string
	is_default_other: boolean
}
export interface Category {
	id: string
	workstream: Stream
	code: string
	name: string
	items: Tag[]
}
export interface Keyword {
	id: string
	category_id: string
	keyword: string
	hit_count: number
}
export interface Rules {
	loss_days: number
	loss_count: number
	sop_days: number
	sop_stores: number
	sop_count: number
	tag_limit: number
}
interface Envelope<T> {
	data: T
}
interface KeywordPage {
	items: Keyword[]
	next_cursor: string | null
}

interface Receipt {
	receipt_only: true
	ids: string[]
	committed: true
}
export function useDictionary() {
	const profile = userModule().profile!
	const headers = contextHeaders(profile)
	const access = tagAccess(profile)
	return {
		access,
		dictionary: {
			async categories() {
				return (await request.get<Envelope<Category[]>>('/v1/tags', { headers })).data.data
			},
			async keywords(category_id?: string, cursor?: string) {
				const params = { category_id, cursor, limit: 20 }
				return (await request.get<Envelope<KeywordPage>>('/v1/free-keywords', { params, headers })).data.data
			},
			async create(category_id: string, input: TagInput) {
				return (
					await request.post<Envelope<Tag | Receipt>>('/v1/tag-items', { category_id, ...input }, { headers })
				).data.data
			},
			async update(id: string, input: Partial<TagInput>) {
				return (await request.patch<Envelope<Tag | Receipt>>('/v1/tag-items/' + id, input, { headers })).data
					.data
			},
			async promote(id: string, input: TagInput) {
				return (
					await request.post<Envelope<Tag | Receipt>>('/v1/free-keywords/' + id + '/promote', input, {
						headers,
					})
				).data.data
			},
			async rules() {
				return (await request.get<Envelope<Rules>>('/v1/rules', { headers })).data.data
			},
			async replaceRules(input: Rules) {
				return (await request.put<Envelope<Rules | Receipt>>('/v1/rules', input, { headers })).data.data
			},
		},
	}
}
export function messageFor(error: unknown) {
	const message = axios.isAxiosError(error) && error.response?.data?.message
	return typeof message === 'string' ? message : '请求失败，请刷新后重试'
}
export function enabled(category: Category) {
	return category.items.filter(item => item.status === 'ENABLED').length
}
