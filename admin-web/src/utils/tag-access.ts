import type { TagInput } from '../api/tag-dict'
import type { Profile } from './profile'

export function tagAccess(profile: Pick<Profile, 'tenant_scope' | 'permissions'>) {
	const can = (code: string) => profile.tenant_scope && profile.permissions.includes(code)
	return {
		tags: can('tag.read'),
		create: can('tag.create'),
		update: can('tag.update'),
		status: can('tag.status'),
		keywords: can('keyword.read'),
		promote: can('keyword.promote') && can('tag.create'),
		rules: can('rule.read'),
		editRules: can('rule.update'),
	}
}
export function tagChanges(previous: TagInput, next: TagInput, access: ReturnType<typeof tagAccess>) {
	const changes: Partial<TagInput> = {}
	if (access.update) {
		if (next.name !== previous.name) changes.name = next.name
		if (next.prompt_hint !== previous.prompt_hint) changes.prompt_hint = next.prompt_hint
		if (next.sort_order !== previous.sort_order) changes.sort_order = next.sort_order
		if (next.counts_as_loss !== undefined && next.counts_as_loss !== previous.counts_as_loss)
			changes.counts_as_loss = next.counts_as_loss
	}
	if (access.status && next.status !== previous.status) changes.status = next.status
	return changes
}
