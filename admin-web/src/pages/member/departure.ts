import type { Departure, HistoryRow, Remainder, departures } from '../../api/departures'
import type { Profile } from '../../utils/profile'

export function membership(value: unknown) {
	return typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value) ? value : ''
}
export function departureAccess(profile: Pick<Profile, 'permissions' | 'tenant_scope'>) {
	const has = (op: string) => profile.permissions.includes(op)
	const preview = profile.tenant_scope && has('departure.preview')
	return {
		preview,
		start: preview && has('departure.start'),
		complete: preview && has('departure.complete'),
		handover: has('handover.preview'),
		defaults: has('store.default.read'),
	}
}
// S5's exact preview has no removal timestamp. On direct links the selected
// membership may be outside the loaded pages. Resolve only its name matches.
export async function historyFor(
	person: Departure,
	rows: HistoryRow[],
	history: ReturnType<typeof departures>['history'],
) {
	const match = (row: HistoryRow) => row.membership_id === person.membership_id
	const listed = rows.find(match)
	if (listed) return listed
	let cursor: string | undefined
	do {
		const page = await history(person.name, cursor)
		const row = page.items.find(match)
		if (row) return row
		cursor = page.next_cursor ?? undefined
	} while (cursor)
}

export function handoverLink(person: Departure, row: Remainder) {
	if (!(row.assignee_count || row.reviewer_count || row.pending_inspection_count)) return
	return {
		path: '/member/handover',
		query: { membership: person.membership_id, store: row.store_id, departure: '1' },
	}
}
export function decision(person: Departure | undefined, selected: string, rights: ReturnType<typeof departureAccess>) {
	if (
		!person ||
		!selected ||
		person.membership_id !== selected ||
		!Array.isArray(person.stores) ||
		!Array.isArray(person.grants)
	)
		return
	if (person.status === 'NONE' && !person.departure_id && rights.start) return 'start'
	// A processing inspection can block completion even when all three counters are zero.
	if (person.status === 'OPEN' && person.departure_id && rights.complete && person.stores.length === 0)
		return 'complete'
}
