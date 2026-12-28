export type Person = { membership_id: string; name: string }
export const statuses = {
	OK: '可用于本店符合条件的任务',
	UNSET: '未配置',
	UNAVAILABLE: '暂时停用或停止接单',
	INVALID: '已失去本店资格',
	TYPE_MISMATCH: '不适用于本次任务',
	UNKNOWN: '资格核验失败，请重试',
}
export type Settings = {
	revision: string
	assignee: Person | null
	reviewer: Person | null
	assignee_reason: keyof typeof statuses
	reviewer_reason: keyof typeof statuses
}
export type Candidates = { assignees: Person[]; reviewers: Person[] }
export const duties = ['assignee', 'reviewer'] as const
export function choices(id: string | null | undefined, rows: Person[]) {
	return !id || rows.some(p => p.membership_id === id)
}
export function label(p: Person) {
	return p.name + ' · ' + p.membership_id
}
export function selection(assignee?: string | null, reviewer?: string | null) {
	return { assignee_membership_id: assignee || null, reviewer_membership_id: reviewer || null }
}
