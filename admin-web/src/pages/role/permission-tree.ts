import type { Permission } from '../../api/roles'

const clients = { WEB: '管理后台', WECHAT_MINI: '小程序', SERVER: '服务端资格' }
const clientOrder = Object.keys(clients) as Permission['clients']

interface ClientGroup {
	title: string
	order: number
	rows: Permission[]
	modules: Map<string, Permission[]>
}

export function permissionTree(items: Permission[]) {
	const groups = new Map<string, ClientGroup>()
	for (const item of items) {
		// 同一操作可用于多个端，按固定端序合并展示，避免重复勾选。
		const platforms = clientOrder.filter(client => item.clients.includes(client))
		const title = platforms.map(client => clients[client]).join(' / ')
		let group = groups.get(title)
		if (!group) {
			group = { title, order: clientOrder.indexOf(platforms[0]), rows: [], modules: new Map() }
			groups.set(title, group)
		}
		group.rows.push(item)
		const rows = group.modules.get(item.module)
		if (rows) rows.push(item)
		else group.modules.set(item.module, [item])
	}
	return Array.from(groups.values()).sort((a, b) => a.order - b.order)
}
