<template>
	<GcPage title="人员与角色" class="access-page" v-loading="loading || searching">
		<template #suffix>
			<el-button v-if="rights.handover" @click="$router.push('/member/handover')">工作交接</el-button>
			<el-button v-if="tab !== 'departures'" @click="reset">刷新</el-button>
			<el-button v-if="has('role.read')" @click="$router.push('/roles')">角色权限管理</el-button>
		</template>
		<template #pageContainer>
			<main class="qc-panel">
				<el-alert v-if="error || failure" type="error" :title="error || failure" :closable="false" />
				<el-tabs v-model="tab">
					<el-tab-pane v-if="has('grant.read')" label="成员授权" name="grants">
						<el-table :data="grants" empty-text="暂无可见授权">
							<el-table-column label="成员" min-width="190">
								<template #default="{ row }">
									<div>{{ row.name }}</div>
									<small>{{ row.membership_id }}</small>
								</template>
							</el-table-column>
							<el-table-column label="角色" min-width="160">
								<template #default="{ row }">{{ grantRoleLabel(row.role_id) }}</template>
							</el-table-column>
							<el-table-column label="可见使用范围" min-width="190">
								<template #default="{ row }">{{ labels(row.use_scopes) }}</template>
							</el-table-column>
							<el-table-column label="可见分配范围" min-width="170">
								<template #default="{ row }">{{ labels(row.assign_scopes) }}</template>
							</el-table-column>
							<el-table-column label="操作" width="190">
								<template #default="{ $index }">
									<el-button
										link
										type="primary"
										v-if="can(grants[$index], 'grant.update')"
										@click="open(grants[$index], grants[$index])"
									>
										调整范围
									</el-button>
									<el-popconfirm
										v-if="can(grants[$index], 'grant.revoke')"
										width="380"
										:title="revokeTitle(grants[$index])"
										@confirm="commit(() => api.revoke(grants[$index]))"
									>
										<template #reference><el-button link type="danger">撤回</el-button></template>
									</el-popconfirm>
								</template>
							</el-table-column>
						</el-table>
						<el-button v-if="cursor" @click="more">加载更多授权</el-button>
					</el-tab-pane>
					<el-tab-pane v-if="has('member.read')" label="企业成员" name="members">
						<div class="tools">
							<el-input
								v-model="keyword"
								clearable
								placeholder="姓名、手机号或末四位"
								@keyup.enter="search()"
								@clear="search()"
							/>
							<el-button @click="search()">查询</el-button>
						</div>
						<el-table :data="members" empty-text="暂无匹配成员">
							<el-table-column label="姓名" prop="name" />
							<el-table-column label="成员编号" prop="membership_id" min-width="310" />
							<el-table-column label="操作">
								<template #default="{ $index }">
									<el-button
										link
										v-if="has('grant.read')"
										type="primary"
										@click="inspect(members[$index])"
									>
										查看授权
									</el-button>
									<el-button
										link
										v-if="
											has('grant.create') &&
											targets.length &&
											createChoices.length &&
											(admin || members[$index].membership_id !== profile.membership_id)
										"
										type="primary"
										@click="open(members[$index])"
									>
										分配角色
									</el-button>
								</template>
							</el-table-column>
						</el-table>
						<el-button v-if="next" @click="search(next)">加载更多成员</el-button>
					</el-tab-pane>
					<el-tab-pane v-if="rights.preview" label="办理离职" name="departures">
						<Departures
							v-if="tab === 'departures'"
							:role-label="grantRoleLabel"
							:scope-label="labels"
							:stores="data.stores"
						/>
					</el-tab-pane>
				</el-tabs>
			</main>
			<el-dialog v-model="visible" width="560px" :title="editing ? '调整范围' : '分配角色'" destroy-on-close>
				<el-alert v-if="failure" :title="failure" type="error" :closable="false" />
				<el-alert v-if="inactive.length" type="warning" :closable="false">
					请先移除已停用的范围或所属区域已停用的门店，再确认授权。{{ labels(inactive) }}
				</el-alert>
				<el-form label-position="top">
					<el-form-item label="成员">{{ person && memberLabel(person) }}</el-form-item>
					<el-form-item label="角色">
						<span v-if="editing">{{ grantRoleLabel(roleId) }}</span>
						<el-select v-else v-model="roleId" filterable placeholder="请选择角色">
							<el-option v-for="id in targets" :key="id" :value="id" :label="grantRoleLabel(id)" />
						</el-select>
					</el-form-item>
					<el-form-item label="使用范围">
						<el-select v-model="use" multiple filterable placeholder="至少选择一项">
							<el-option v-for="item in choices" :key="item.value" v-bind="item" />
						</el-select>
					</el-form-item>
					<el-form-item v-if="admin" label="可分配范围（须在使用范围内）">
						<el-select v-model="assign" multiple filterable placeholder="默认不允许分配">
							<el-option v-for="item in assignChoices" :key="item.value" v-bind="item" />
						</el-select>
					</el-form-item>
				</el-form>
				<template #footer>
					<el-button @click="visible = false" :disabled="busy">取消</el-button>
					<el-button type="primary" :disabled="!valid" :loading="busy" @click="save">确认授权</el-button>
				</template>
			</el-dialog>
		</template>
	</GcPage>
</template>
<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import Departures from './Departures.vue'
import { departureAccess } from './departure'
import GcPage from '@/components/custom-page/index.vue'
import userModule from '@/store/user.module'
import { identity } from '@/utils/identity'
import { management, type Member, type Grant, type Scope } from '@/api/roles'
import { reason, useList } from '@/api/organization'
import {
	activeRoots,
	options,
	key,
	decode,
	grantRoots,
	grantTargets,
	memberLabel,
	permitted,
	roleName,
	useCommit,
} from '../role/access'
const profile = userModule().profile!
const admin = profile.grant_id === null
const api = management(profile)
const has = (op: string) => profile.permissions.includes(op)
const can = (row: Grant, op: string) => permitted(profile.permissions, row, op)
const rights = departureAccess(profile)
const route = useRoute(),
	router = useRouter()
const tab = ref(
	rights.preview && 'departure' in route.query
		? 'departures'
		: has('grant.read')
			? 'grants'
			: has('member.read')
				? 'members'
				: 'departures',
)
watch(tab, value => {
	if (value !== 'departures' && 'departure' in route.query) void router.replace('/member')
})
const grants = ref<Grant[]>([]),
	members = ref<Member[]>([])
const cursor = ref<string | null>(null),
	next = ref<string | null>(null)
const keyword = ref(''),
	searching = ref(false)
let lastSearch = ''
const { data, loading, error, reload } = useList(
	async () => {
		grants.value = []
		cursor.value = null
		members.value = []
		next.value = null
		const [roles, regions, stores, page] = await Promise.all([
			has('role.read') ? api.roles() : [],
			has('region.read') ? api.regions() : [],
			has('store.read') ? api.stores() : profile.stores,
			has('grant.read') ? api.grants() : null,
		])
		if (has('member.read')) await search()
		grants.value = page?.items ?? []
		cursor.value = page?.next_cursor ?? null
		return { roles, regions, stores, roots: page?.assign_scopes ?? [], ids: page?.assignable_role_ids ?? [] }
	},
	{ roles: [], regions: [], stores: [], roots: [], ids: [] },
)
const visible = ref(false),
	person = ref<Member>(),
	editing = ref<Grant>(),
	roleId = ref('')
const use = ref<string[]>([]),
	assign = ref<string[]>([])
const {
	busy,
	error: failure,
	commit,
} = useCommit(
	() => identity.reload('member'),
	async () => {
		visible.value = false
		await reload()
	},
)
const targets = computed(() => grantTargets(data.value.ids, has('role.read') ? data.value.roles : undefined))
function grantRoleLabel(id: string) {
	return roleName(data.value.roles, id, true)
}
function revokeTitle(row: Grant) {
	return '确认撤回「' + memberLabel(row) + '」的「' + grantRoleLabel(row.role_id) + '」授权？'
}
function choicesFor(roots: Scope[]) {
	const { regions, stores } = data.value
	return options(activeRoots(roots, regions, stores), regions, stores)
}
const createChoices = computed(() => choicesFor(data.value.roots))
const choices = computed(() => {
	const row = editing.value
	if (!row) return createChoices.value
	const self = !admin && row.membership_id === profile.membership_id
	return choicesFor(grantRoots(data.value.roots, row, profile.permissions, self))
})
const assignChoices = computed(() => choicesFor(use.value.map(decode)))
const inactive = computed(() => {
	const selected = [...new Set([...use.value, ...assign.value])].map(decode)
	const active = new Set(activeRoots(selected, data.value.regions, data.value.stores).map(key))
	return selected.filter(scope => !active.has(key(scope)))
})
const valid = computed(
	() =>
		!!roleId.value &&
		use.value.length > 0 &&
		use.value.every(id => choices.value.some(c => c.value === id)) &&
		assign.value.every(id => assignChoices.value.some(c => c.value === id)),
)
function labels(scopes: Scope[]) {
	const { regions, stores } = data.value
	return scopes.map(s => options([s], regions, stores).find(c => c.value === key(s))?.label).join('、') || '—'
}
function open(member: Member, row?: Grant) {
	failure.value = ''
	person.value = member
	editing.value = row
	roleId.value = row?.role_id ?? ''
	use.value = row?.use_scopes.map(key) ?? []
	assign.value = admin && row ? row.assign_scopes.map(key) : []
	visible.value = true
}
function save() {
	if (!valid.value) return
	const row = editing.value
	const scopes = { use_scopes: use.value.map(decode), ...(admin && { assign_scopes: assign.value.map(decode) }) }
	return commit(() => (row ? api.update(row, scopes) : api.grant(person.value!, roleId.value, scopes)))
}
function reset() {
	failure.value = ''
	return reload()
}
async function search(after?: string) {
	if (searching.value) return
	searching.value = true
	try {
		if (!after) {
			lastSearch = keyword.value
			members.value = []
			next.value = null
		}
		const result = await api.members(lastSearch, after)
		members.value.push(...result.items)
		next.value = result.next_cursor
	} catch (e) {
		failure.value = reason(e)
	} finally {
		searching.value = false
	}
}
async function inspect(row: Member) {
	searching.value = true
	try {
		grants.value = await api.associated({ membership_id: row.membership_id })
		cursor.value = null
		tab.value = 'grants'
	} catch (e) {
		failure.value = reason(e)
	} finally {
		searching.value = false
	}
}
async function more() {
	if (!cursor.value || searching.value) return
	searching.value = true
	try {
		const page = await api.grants(cursor.value)
		grants.value.push(...page.items)
		cursor.value = page.next_cursor
	} catch (e) {
		failure.value = reason(e)
	} finally {
		searching.value = false
	}
}
</script>
<style scoped src="../role/page.css"></style>
