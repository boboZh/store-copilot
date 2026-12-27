import type { Scope } from '@/api/organization'

export function scopeChanges(existing: Scope[], desired: Scope[], editingSelf: boolean) {
	const same = (a: Scope, b: Scope) => a.scope_id === b.scope_id && a.scope_type === b.scope_type
	const removals = existing.filter(s => !desired.some(d => same(s, d)))
	const grants = desired.filter(d => !existing.some(s => same(s, d)))
	// 本人换区时，先解除唯一有效管辖会使后续请求失去门店访问权限。
	return editingSelf ? [...grants, ...removals] : [...removals, ...grants]
}
