export interface WorkRow {
	membershipId: string
	name: string
	storeId: string
	storeName: string
	roles?: { id: string; name: string }[]
	assigneeCount: number
	reviewerCount: number
	pendingInspectionCount: number
}
type Read = <T>(path: string, params?: object) => Promise<T>
interface Page<T> {
	items: T[]
	next_cursor: string | null
}

async function all<T>(read: Read, path: string) {
	const rows: T[] = []
	let cursor: string | null = null
	do {
		const page: Page<T> = await read(path, { limit: 100, cursor: cursor ?? undefined })
		rows.push(...page.items)
		cursor = page.next_cursor
	} while (cursor)
	return rows
}

export async function loadDashboard(permissions: string[], read: Read, platform = false) {
	const result: { stores?: number; members?: number; tags?: number; alerts?: WorkRow[] } = {}
	const can = (code: string) => permissions.includes(code)
	await Promise.allSettled([
		can('store.read') && all(read, 'stores').then(rows => (result.stores = rows.length)),
		can('grant.read') &&
			all<{ membership_id: string }>(read, 'grants').then(rows => {
				if (rows.some(r => !r.membership_id)) throw new Error('授权数据不完整')
				result.members = new Set(rows.map(r => r.membership_id)).size
			}),
		can('tag.read') &&
			read<{ items: { status: string }[] }[]>('tags').then(
				groups =>
					(result.tags = groups.reduce((n, g) => n + g.items.filter(t => t.status === 'ENABLED').length, 0)),
			),
		can('handover.preview') &&
			read<{ items: WorkRow[] }>('work/members', platform ? undefined : { pendingOnly: true }).then(
				({ items }) => {
					if (items.some(r => !r.membershipId)) throw new Error('交接数据不完整')
					if (platform) {
						if (
							items.some(
								row =>
									'roles' in row ||
									![row.assigneeCount, row.reviewerCount, row.pendingInspectionCount].every(
										n => Number.isSafeInteger(n) && n >= 0,
									) ||
									!(row.assigneeCount + row.reviewerCount + row.pendingInspectionCount),
							)
						)
							throw new Error('工作汇总数据不完整')
						result.alerts = items
						return
					}
					result.alerts = items.filter(
						r => r.roles?.length === 0 && r.assigneeCount + r.reviewerCount + r.pendingInspectionCount > 0,
					)
				},
			),
	])
	return result
}

export function workTotals(rows: WorkRow[]) {
	return rows.reduce(
		(total, r) => ({
			assignee: total.assignee + r.assigneeCount,
			reviewer: total.reviewer + r.reviewerCount,
			inspection: total.inspection + r.pendingInspectionCount,
		}),
		{ assignee: 0, reviewer: 0, inspection: 0 },
	)
}
