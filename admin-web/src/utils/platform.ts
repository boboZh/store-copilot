import {
	actions,
	choices,
	nodes,
	summary,
	type NodeFilter,
	type Summary,
	type Selection,
	type View,
	binding,
	switched,
} from '../../../shared/platform-v2'
import { contextHeaders } from './tenant'
import type { Profile } from './profile'
import request from './request'

export const isolated = import.meta.env.VITE_PLATFORM_V2 === 'true'
export const bff = isolated ? '/v2/bff' : '/v1/bff'

export function localProfile(raw: unknown): Profile {
	const p = summary(raw)
	return {
		...p,
		platform: p,
		roles: [],
		current_role_id: p.selection?.role_id ?? null,
		grant_id: p.selection?.grant_id ?? null,
		tenant_scope: p.view?.kind === 'TENANT',
		region_ids: [],
		stores: [],
		permissions: [],
	}
}
export async function pageActions(p: Summary, path: string, signal: AbortSignal) {
	if (p.access !== 'READY') return []
	const operations = ['handover.preview', 'departure.preview', 'tag.read', 'keyword.read', 'rule.read']
	if (p.view?.kind === 'STORE') operations.push('store.default.read')
	if (path === '/org') operations.push('store.default.update')
	if (path === '/member/handover') operations.push('handover.submit')
	if (path === '/member') operations.push('departure.start', 'departure.complete')
	if (path === '/tag-dict')
		operations.push('tag.create', 'tag.update', 'tag.status', 'keyword.promote', 'rule.update')
	const targets = p.view?.kind === 'STORE' ? [p.view.id] : []
	const reply = await request.post(
		'/v2/me/actions',
		{ operations, purpose: 'OPEN', store_ids: targets },
		{ signal, headers: contextHeaders(p) },
	)
	return actions(reply.data, operations)
}
export async function readRoles(p: Summary, cursor?: string) {
	const response = await request.get('/v2/me/roles', { headers: contextHeaders(p), params: { cursor } })
	return choices(response.data)
}
export async function readNodes(p: Summary, filter: NodeFilter) {
	const response = await request.get('/v2/me/nodes', { headers: contextHeaders(p), params: filter })
	return nodes(response.data, filter)
}
export async function changeView(p: Summary, role: Selection, view?: View) {
	const result = await request.put(
		'/v2/me/context',
		{ ...binding(role), view },
		{ headers: { ...contextHeaders(p), 'Idempotency-Key': crypto.randomUUID() } },
	)
	switched(p, summary(result.data), role, view)
}
