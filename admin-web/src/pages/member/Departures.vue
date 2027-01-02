<template>
	<section v-loading="loading || saving" class="departure">
		<el-alert v-if="failure" :title="failure" type="error" :closable="false" />
		<template v-if="!selected">
			<div class="tools">
				<el-input
					v-model="keyword"
					placeholder="历史姓名或完整任职 ID"
					clearable
					@clear="search()"
					@keyup.enter="search()"
				/>
				<el-button type="primary" @click="search()">查询</el-button>
				<span>同名或重新入企的成员，请按任职 ID 区分。</span>
			</div>
			<el-table :data="rows" row-key="membership_id" empty-text="未找到匹配的任职记录">
				<el-table-column label="姓名快照" prop="name" min-width="120" />
				<el-table-column label="任职 ID" prop="membership_id" min-width="305" />
				<el-table-column label="本产品状态" min-width="140">
					<template #default="{ $index }">
						<el-tag :type="rows[$index].removed_at ? 'warning' : 'info'">
							{{ statusLabel(rows[$index]) }}
						</el-tag>
					</template>
				</el-table-column>
				<el-table-column label="操作" width="120">
					<template #default="{ row }">
						<el-button link type="primary" @click="inspect(row.membership_id)">核对任职</el-button>
					</template>
				</el-table-column>
			</el-table>
			<el-button v-if="cursor" @click="search(cursor)">加载更多任职</el-button>
		</template>
		<template v-else>
			<div class="tools">
				<el-button @click="back">返回列表</el-button>
				<el-button @click="inspect(selected)">重新核对</el-button>
				<span>任职 ID {{ selected }}</span>
			</div>
			<template v-if="person">
				<header>
					<div>
						<h2>
							{{ person.name }}
							<el-tag>{{ state[person.status] }}</el-tag>
							<el-tag v-if="removed" type="warning">已移除</el-tag>
						</h2>
						<p v-if="person.status === 'DONE'">本产品离职已办结，原任职已停用。</p>
						<p v-else-if="removed">原任职已停用。补交接仍须逐店选择具备资格的接任人。</p>
						<p v-else>办理期间停止新派入。请在 IAM 单独安排管理权接替和成员移除。</p>
					</div>
					<el-popconfirm
						v-if="action"
						:key="selected + action"
						:title="confirmation"
						width="360"
						confirm-button-text="确认"
						@confirm="submit"
					>
						<template #reference>
							<el-button type="primary" :disabled="saving">
								{{ action === 'complete' ? '完成离职' : removed ? '开始补办' : '开始办理' }}
							</el-button>
						</template>
					</el-popconfirm>
					<el-button v-else-if="person.status === 'OPEN' && rights.complete" disabled>完成离职</el-button>
				</header>
				<h3>门店余量与默认职责</h3>
				<p v-if="!person.stores.length">已核对全部门店，未结工作和默认职责均已清零。</p>
				<template v-else>
					<p>请按门店和职责分批交接。更换或清空默认人不会转移已有任务。</p>
					<article v-for="row in person.stores" :key="row.store_id">
						<div class="store">
							<strong>{{ storeName(row.store_id) }}</strong>
							<small>{{ row.store_id }}</small>
							<el-button
								v-if="
									rights.handover &&
									(profile.platform || activeStore(row.store_id)) &&
									handoverLink(person, row)
								"
								link
								type="primary"
								@click="$router.push(handoverLink(person, row)!)"
							>
								按职责交接
							</el-button>
							<el-button
								v-if="
									rights.defaults &&
									activeStore(row.store_id) &&
									(row.default_assignee || row.default_reviewer)
								"
								link
								type="primary"
								@click="defaults = activeStore(row.store_id)"
							>
								默认责任人
							</el-button>
						</div>
						<dl>
							<div>
								<dt>待执行</dt>
								<dd>{{ row.assignee_count }}</dd>
							</div>
							<div>
								<dt>待复核</dt>
								<dd>{{ row.reviewer_count }}</dd>
							</div>
							<div>
								<dt>待确认巡查</dt>
								<dd>{{ row.pending_inspection_count }}</dd>
							</div>
							<div>
								<dt>默认执行人</dt>
								<dd>{{ defaultLabel(row.default_assignee) }}</dd>
							</div>
							<div>
								<dt>默认复核人</dt>
								<dd>{{ defaultLabel(row.default_reviewer) }}</dd>
							</div>
						</dl>
						<p class="blockers">{{ row.blockers.join('。') }}</p>
					</article>
				</template>
				<template v-if="!profile.platform">
					<h3>办结时撤销的授权</h3>
					<el-table v-if="person.grants.length" :data="person.grants">
						<el-table-column label="角色" min-width="170">
							<template #default="{ row }">{{ roleLabel(row.role_id) }}</template>
						</el-table-column>
						<el-table-column label="使用范围" min-width="180">
							<template #default="{ row }">{{ scopeLabel(row.use_scopes) }}</template>
						</el-table-column>
						<el-table-column label="分配范围" min-width="180">
							<template #default="{ row }">{{ scopeLabel(row.assign_scopes) }}</template>
						</el-table-column>
					</el-table>
					<p v-else>当前没有待撤销的本地授权。</p>
				</template>
			</template>
			<p v-else-if="!loading">尚未确认余量，请重新核对后再办理。</p>
		</template>
		<DefaultsDialog v-if="defaults" :store="defaults" @close="closeDefaults" />
	</section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import axios from 'axios'
import userModule from '@/store/user.module'
import { identity } from '@/utils/identity'
import { departures, type Departure, type HistoryRow } from '@/api/departures'
import { reason, type Store } from '@/api/organization'
import type { Scope } from '@/api/roles'
import DefaultsDialog from '../org/DefaultsDialog.vue'
import { decision, departureAccess, handoverLink, historyFor, membership } from './departure'

const props = defineProps<{
	roleLabel: (id: string) => string
	scopeLabel: (scopes: Scope[]) => string
	stores: Pick<Store, 'id' | 'name' | 'store_code'>[]
}>()
const route = useRoute(),
	router = useRouter()
const profile = userModule().profile!
const rights = departureAccess(profile)
const api = departures(profile)
const state = { NONE: '未开始', OPEN: '办理中', DONE: '已办结' }
const keyword = ref(''),
	cursor = ref<string | null>(null)
const rows = ref<HistoryRow[]>([])
const selected = ref(''),
	person = ref<Departure>()
const loading = ref(false),
	saving = ref(false),
	failure = ref('')
const defaults = ref<(typeof profile.stores)[number]>()
const removed = ref(false)
const action = computed(() => decision(person.value, selected.value, rights))
const confirmation = computed(() => {
	const label = person.value?.name + ' · ' + selected.value
	return action.value === 'complete'
		? (profile.platform ? '确认办结交接并停用 ' : '确认撤销本地授权并停用 ') + label + ' 的本产品访问？'
		: '确认开始办理 ' + label + ' 的离职并停止新派入？'
})
function statusLabel(person: HistoryRow) {
	if (person.removed_at) return '已移除'
	return { ACTIVE: '已启用', LEAVING: '办理中', DISABLED: '已停用' }[person.access_status]
}
function defaultLabel(assigned: boolean) {
	if (!assigned) return '非此人'
	if (removed.value) return '已失效 · ' + person.value?.name
	return (person.value?.status === 'OPEN' ? '停止接单 · ' : '') + person.value?.name
}
function activeStore(id: string) {
	return profile.stores.find(s => s.id === id)
}
function storeName(id: string) {
	const store = props.stores.find(s => s.id === id) ?? activeStore(id)
	return store ? store.name + ' · ' + store.store_code : '门店 · ' + id
}
function closeDefaults() {
	defaults.value = undefined
	void inspect(selected.value)
}
let lastKeyword = ''
async function search(after?: string) {
	if (loading.value || saving.value || !rights.preview) return
	if (!after) {
		lastKeyword = keyword.value.trim()
		if (membership(lastKeyword)) return inspect(lastKeyword)
		rows.value = []
		cursor.value = null
	}
	loading.value = true
	failure.value = ''
	try {
		const page = await api.history(lastKeyword, after)
		rows.value.push(...page.items)
		cursor.value = page.next_cursor
	} catch (e) {
		failure.value = reason(e)
	} finally {
		loading.value = false
	}
}
async function back() {
	if (loading.value || saving.value) return
	selected.value = ''
	person.value = undefined
	failure.value = ''
	if ('departure' in route.query) await router.replace('/member')
	if (!rows.value.length) {
		keyword.value = ''
		await search()
	}
}
async function inspect(id: string) {
	if (loading.value || saving.value || !rights.preview || !membership(id)) return
	loading.value = true
	selected.value = id
	person.value = undefined
	failure.value = ''
	try {
		const current = await api.preview(id)
		if (current.membership_id !== id || !Array.isArray(current.stores) || !Array.isArray(current.grants)) {
			failure.value = '任职或余量未确认'
			return
		}
		const entry = await historyFor(current, rows.value, api.history)
		if (!entry) {
			failure.value = '未找到对应任职，请返回列表重新查询'
			return
		}
		removed.value = !!entry.removed_at
		person.value = current
	} catch (e) {
		failure.value = reason(e)
	} finally {
		loading.value = false
	}
}
onMounted(async () => {
	const id = membership(route.query.departure)
	if (id) await inspect(id)
	else await search()
})
async function submit() {
	const current = person.value
	if (!current || saving.value || loading.value || !action.value) return
	saving.value = true
	failure.value = ''
	try {
		if (action.value === 'start') await api.start(current.membership_id)
		else await api.complete(current.departure_id!, current.revision)
		identity.reload('member?departure=' + current.membership_id)
	} catch (e) {
		const details = axios.isAxiosError(e) && e.response?.status === 409 ? e.response.data?.details : undefined
		if (details?.reason === 'DEPARTURE_BLOCKED' && Array.isArray(details.stores) && details.stores.length) {
			person.value = { ...current, stores: details.stores }
		} else person.value = undefined
		failure.value = reason(e)
	} finally {
		saving.value = false
	}
}
</script>
<style scoped>
.departure {
	color: var(--qc-ink);
	overflow-wrap: anywhere;
	padding: 0 2px 18px;
	font-size: 14px;
}
.tools,
header,
.store,
h2 {
	display: flex;
	align-items: center;
	gap: 12px;
	flex-wrap: wrap;
}
.tools {
	margin: 4px 0 16px;
	color: var(--qc-muted);
}
.tools .el-input {
	max-width: 320px;
}
header {
	padding: 18px 20px;
	background: var(--qc-subtle);
	border-radius: 10px;
	justify-content: space-between;
}
h2 {
	margin: 0;
	font-size: 19px;
}
h3 {
	margin: 22px 0 10px;
	font-size: 16px;
}
p {
	color: var(--qc-muted);
	line-height: 1.6;
	margin: 6px 0;
}
article {
	border: 1px solid var(--qc-line);
	padding: 16px 18px 10px;
	border-radius: 10px;
	margin: 12px 0;
}
small {
	color: var(--qc-muted);
	margin-right: auto;
	font-size: 13px;
}
dl {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
	gap: 12px;
	margin: 14px 0;
	padding: 12px 0;
	border-block: 1px solid var(--qc-line);
}
dt {
	color: var(--qc-muted);
	font-size: 13px;
}
dd {
	font-size: 16px;
	margin: 6px 0 0;
	font-weight: 600;
}
.blockers {
	color: var(--qc-warning);
}
.el-table {
	--el-table-header-bg-color: var(--qc-subtle);
	--el-table-header-text-color: var(--qc-muted);
}
</style>
