import type { WorkRow } from '../home/dashboard'
export const pending = (row: WorkRow) => row.assigneeCount + row.reviewerCount + row.pendingInspectionCount
export function matchRow(row: WorkRow, membership: unknown, store: unknown, filter: string) {
	if ((membership && row.membershipId !== membership) || (store && row.storeId !== store)) return false
	if (filter === 'all') return true
	return pending(row) > 0 && (filter === 'pending' || row.roles?.length === 0)
}
