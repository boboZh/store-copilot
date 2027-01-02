// Menu visibility and direct navigation share the same entry requirements.
export const managementEntries =
	import.meta.env?.VITE_PLATFORM_V2 === 'true'
		? [
				{ path: '/org', title: '门店默认人', any: ['store.default.read'] },
				{ path: '/member', title: '离职交接', any: ['departure.preview'] },
				{ path: '/member/handover', title: '工作交接', any: ['handover.preview'] },
				{ path: '/tag-dict', title: '标签字典与规则', any: ['tag.read', 'keyword.read', 'rule.read'] },
			]
		: [
				{ path: '/org', title: '组织与门店', any: ['region.read', 'store.read', 'store.default.read'] },
				{ path: '/member', title: '人员与角色', any: ['member.read', 'grant.read', 'departure.preview'] },
				{ path: '/roles', title: '角色权限管理', any: ['role.read'] },
				{ path: '/member/handover', title: '工作交接', any: ['handover.preview'] },
				{ path: '/tag-dict', title: '标签字典与规则', any: ['tag.read', 'keyword.read', 'rule.read'] },
			]
export function available(entry: (typeof managementEntries)[number], permissions: string[], tenantScope = false) {
	return entry.any.some(code => permissions.includes(code) && (code !== 'departure.preview' || tenantScope))
}
