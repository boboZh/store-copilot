// Pending modules expose their permission boundary, never their legacy forms.
export const managementEntries = [
	{ path: '/org', title: '组织与门店', any: ['region.read', 'store.read', 'store.default.read'] },
	{ path: '/member', title: '人员与角色', any: ['member.read', 'grant.read', 'departure.preview'] },
	{ path: '/roles', title: '角色权限管理', any: ['role.read'] },
	{ path: '/member/handover', title: '工作交接', any: ['handover.preview'] },
	{ path: '/tag-dict', title: '标签字典与规则', any: ['tag.read', 'keyword.read', 'rule.read'] },
]
export function available(entry: (typeof managementEntries)[number], permissions: string[], tenantScope = false) {
	return entry.any.some(code => permissions.includes(code) && (code !== 'departure.preview' || tenantScope))
}
