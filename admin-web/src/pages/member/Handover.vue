<template>
	<GcPage class="management" title="工作交接" subheading="按门店和职责交接未结事项" v-loading="loading">
		<template #suffix>
			<el-button v-if="back" @click="$router.push({ path: '/member', query: { departure: back } })">
				返回离职办理
			</el-button>
			<el-button @click="reload">刷新</el-button>
		</template>
		<template #toolbar>
			<div class="tools">
				<el-alert v-if="error" type="error" :title="error" :closable="false" />
				<el-input
					v-model="keyword"
					@keyup.enter="reload"
					@clear="reload"
					placeholder="搜索历史姓名或店名，按回车查询"
					clearable
					:prefix-icon="Search"
				/>
				<el-radio-group v-if="!profile.platform" v-model="filter">
					<el-radio-button value="all">全部人员</el-radio-button>
					<el-radio-button value="pending">有未结事项</el-radio-button>
					<el-radio-button value="unbound">无绑定待交接</el-radio-button>
				</el-radio-group>
				<el-button v-if="specific" link type="primary" @click="clear">清除人员限定</el-button>
			</div>
		</template>
		<RecordsTable :rows="filtered">
			<el-table-column label="原负责人" min-width="130">
				<template #default="{ row }">
					<strong>{{ row.name }}</strong>
					<div class="muted">任职 ID {{ row.membershipId }}</div>
				</template>
			</el-table-column>
			<el-table-column label="门店" min-width="190">
				<template #default="{ row }">
					{{ row.storeName }}
					<div class="muted">门店 ID {{ row.storeId }}</div>
				</template>
			</el-table-column>
			<el-table-column v-if="!profile.platform" label="本店角色" min-width="145">
				<template #default="{ row }">
					<span v-if="row.roles.length">
						{{ (row as WorkRow).roles?.map(role => role.name).join('、') }}
					</span>
					<el-tag v-else type="warning">无有效绑定</el-tag>
				</template>
			</el-table-column>
			<el-table-column
				v-for="d in duties"
				:key="d.kind"
				:label="d.name"
				:prop="d.field"
				align="right"
				width="105"
			/>
			<el-table-column label="操作" width="115" fixed="right">
				<template #default="{ row }">
					<el-button link type="primary" :disabled="!pending(row as WorkRow)" @click="open(row as WorkRow)">
						{{ canSubmit ? '工作交接' : '查看预览' }}
					</el-button>
				</template>
			</el-table-column>
		</RecordsTable>
		<GcDialog
			v-model="visible"
			:title="canSubmit ? '工作交接' : '交接预览'"
			width="540px"
			:loading="busy"
			:show-footer="canSubmit"
			:disabled="!target || !preview?.count || fetching"
			submit-text="确认交接"
			@ok="submit"
			@close="sequence++"
		>
			<template v-if="person">
				<div class="identity">
					<strong>{{ person.name }}</strong>
					· {{ person.storeName }} · 任职 ID {{ person.membershipId }}
					<div>门店 ID {{ person.storeId }}</div>
				</div>
				<el-form label-position="top" :disabled="busy">
					<el-form-item label="交接职责">
						<el-radio-group v-model="kind" @change="loadPreview">
							<el-radio-button
								v-for="d in duties"
								:key="d.kind"
								:value="d.kind"
								:disabled="!person[d.field]"
							>
								{{ d.name }} {{ person[d.field] }}
							</el-radio-button>
						</el-radio-group>
					</el-form-item>
					<el-alert v-if="message" type="warning" :title="message" :closable="false" />
					<div v-loading="fetching">
						<el-form-item label="接收人">
							<el-select
								v-if="canSubmit"
								v-model="target"
								filterable
								placeholder="选择具备接收资格的成员"
								:disabled="!preview?.count || !preview.options.length"
							>
								<el-option
									v-for="p in preview?.options"
									:key="p.membershipId"
									:value="p.membershipId"
									:label="p.name + ' · ' + p.membershipId"
								/>
							</el-select>
							<ul
								v-else-if="preview?.options.length"
								class="candidates"
								aria-label="接收人候选"
								tabindex="0"
							>
								<li v-for="p in preview.options" :key="p.membershipId">
									{{ p.name }} · {{ p.membershipId }}
								</li>
							</ul>
							<span v-else-if="preview && !preview.count">暂无候选人</span>
						</el-form-item>
						<p v-if="preview?.count && !preview.options.length">
							本店暂无符合该职责的接收人，请先核对接任权限和门店范围。
						</p>
						<p v-if="preview">
							本批共
							<strong>{{ preview.count }}</strong>
							项{{ duties.find(d => d.kind === kind)?.name }}，其他职责保持不变。
						</p>
					</div>
				</el-form>
			</template>
			<template #footerLeft>
				<el-button :disabled="busy || fetching" @click="loadPreview">重新预览</el-button>
			</template>
		</GcDialog>
	</GcPage>
</template>
<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import { Search } from '@element-plus/icons-vue'
import GcPage from '@/components/custom-page/index.vue'
import GcDialog from '@/components/custom-dialog/index.vue'
import RecordsTable from '../org/RecordsTable.vue'
import { organization, reason, useList, type Preview, type Kind } from '@/api/organization'
import type { WorkRow } from '../home/dashboard'
import userModule from '@/store/user.module'
import { departureAccess, membership } from './departure'
import { pending, matchRow } from './handover'
const profile = userModule().profile!
const api = organization(profile)
const canSubmit = profile.permissions.includes('handover.submit')
import '../org/management.scss'
const duties = [
	{ kind: 'ASSIGNEE', name: '执行任务', field: 'assigneeCount' },
	{ kind: 'REVIEWER', name: '复核任务', field: 'reviewerCount' },
	{ kind: 'PENDING_INSPECTION', name: '待确认巡查', field: 'pendingInspectionCount' },
] as const
const route = useRoute(),
	router = useRouter()
const keyword = ref(''),
	filter = ref(profile.platform ? 'pending' : route.query.filter === 'unbound' ? 'unbound' : 'all')
const back = computed(
	() => route.query.departure === '1' && departureAccess(profile).preview && membership(route.query.membership),
)
const specific = computed(() => route.query.membership || route.query.store)
function clear() {
	void router.replace('/member/handover')
}
const { data, reload, loading, error } = useList(() => api.work(keyword.value.trim() || undefined), [] as WorkRow[])
const filtered = computed(() =>
	data.value.filter(p => matchRow(p, route.query.membership, route.query.store, filter.value)),
)
const person = ref<WorkRow>(),
	visible = ref(false),
	kind = ref<Kind>('ASSIGNEE'),
	target = ref('')
const preview = ref<Preview>(),
	message = ref(''),
	busy = ref(false),
	fetching = ref(false)
let sequence = 0
// Only auto-open when arriving from a specific person, never after submitting.
watch(
	data,
	() => {
		if (!route.query.membership || !route.query.store) return
		const row = filtered.value[0]
		if (row && pending(row)) open(row)
		else if (!error.value) ElMessage.info('该成员在此门店暂无未结事项')
	},
	{ once: true },
)
function open(row: WorkRow) {
	person.value = row
	kind.value = duties.find(d => row[d.field] > 0)!.kind
	visible.value = true
	void loadPreview()
}
async function loadPreview() {
	const row = person.value
	if (!row) return
	const request = ++sequence
	target.value = ''
	message.value = ''
	preview.value = undefined
	fetching.value = true
	try {
		const result = await api.preview(row.storeId, row.membershipId, kind.value)
		if (request === sequence) preview.value = result
	} catch (e) {
		if (request === sequence) message.value = reason(e)
	} finally {
		if (request === sequence) fetching.value = false
	}
}
async function submit() {
	const row = person.value
	if (!canSubmit || !row || !target.value || !preview.value?.count || busy.value) return
	busy.value = true
	try {
		const result = await api.transfer({
			sourceMembershipId: row.membershipId,
			storeId: row.storeId,
			kind: kind.value,
			targetMembershipId: target.value,
			version: preview.value.version,
		})
		ElMessage.success('已交接 ' + result.transferred + ' 项')
		visible.value = false
		await reload()
	} catch (e) {
		preview.value = undefined
		target.value = ''
		message.value = reason(e) + '。请重新预览后核对。'
	} finally {
		busy.value = false
	}
}
</script>
<style scoped>
.identity {
	overflow-wrap: anywhere;
	line-height: 1.6;
	background: var(--qc-subtle);
	padding: 14px 16px;
	margin-bottom: 20px;
	border-radius: 8px;
}
.candidates {
	width: 100%;
	max-height: 192px;
	overflow-y: auto;
	overflow-wrap: anywhere;
	margin: 0;
	padding: 0;
	list-style: none;
}
p {
	line-height: 1.8;
	color: var(--qc-muted);
}
</style>
