import type { Region, Store } from '@/api/organization'
type Branch = Region & { children: Branch[] }
export function regionTree(regions: Region[]) {
	const nodes = new Map<string, Branch>()
	for (const region of [...regions].sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name, 'zh')))
		nodes.set(region.id, { ...region, children: [] })
	const roots: Branch[] = []
	for (const node of nodes.values()) {
		const parent = node.parent_id && nodes.get(node.parent_id)
		if (parent) parent.children.push(node)
		else roots.push(node)
	}
	return roots
}
export function canCreateRegion(permissions: string[], tenant: boolean, regions: Region[]) {
	return permissions.includes('region.create') && (tenant || regions.length > 0)
}
export function canMove(permissions: string[], stores: Store[], regions: Region[], source: string, target: string) {
	const store = stores.find(s => s.id === source)
	return (
		permissions.includes('store.move') &&
		!!store &&
		store.region_id !== target &&
		regions.some(r => r.id === target)
	)
}
