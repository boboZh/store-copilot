<template>
	<GcPage class="management" title="工作交接" subheading="按门店和职责交接未结事项" v-loading="loading">
		<template #suffix><el-button @click="reload">刷新</el-button></template>
		<template #toolbar>
			<div class="tools">
				<el-alert v-if="error" type="error" :title="error" :closable="false" />
				<el-input v-model="keyword" placeholder="搜索姓名、店名或门店 ID" clearable :prefix-icon="Search" />
				<el-radio-group v-model="filter">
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
					<div class="muted">账号尾号 {{ row.userId.slice(-6) }}</div>
				</template>
			</el-table-column>
			<el-table-column label="门店" min-width="190">
				<template #default="{ row }">
					{{ row.storeName }}
					<div class="muted">门店 ID {{ row.storeId }}</div>
				</template>
			</el-table-column>
			<el-table-column label="本店角色" min-width="145">
				<template #default="{ row }">
					<span v-if="row.roles.length">
						{{ (row as WorkRow).roles.map(role => roles[role]).join('、') }}
					</span>
					<el-tag v-else type="warning">无有效绑定</el-tag>
				</template>
			</el-table-column>
			<el-table-column
				v-for="d in duties"
				:key="d.kind"
				:label="d.name"
				:prop="d.field"
				align="center"
				width="105"
			/>
			<el-table-column label="操作" width="115" fixed="right">
				<template #default="{ row }">
					<el-button link type="primary" :disabled="!pending(row as WorkRow)" @click="open(row as WorkRow)">
						工作交接
					</el-button>
				</template>
			</el-table-column>
		</RecordsTable>
		<GcDialog
			v-model="visible"
			:title="kind === 'ASSIGNEE' ? '执行任务交接' : '复核与巡查交接'"
			width="540px"
			:loading="busy"
			:disabled="!target || !preview?.count || fetching"
			submit-text="确认交接"
			@ok="submit"
			@close="sequence++"
		>
			<template v-if="person">
				<div class="identity">
					<strong>{{ person.name }}</strong>
					· {{ person.storeName }} · 账号尾号 {{ person.userId.slice(-6) }}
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
								v-model="target"
								filterable
								placeholder="选择具备接收资格的成员"
								:disabled="!preview?.count || !preview.options.length"
							>
								<el-option
									v-for="p in preview?.options"
									:key="p.userId"
									:value="p.userId"
									:label="p.name + ' · ' + p.userId.slice(-6)"
								/>
							</el-select>
						</el-form-item>
						<p v-if="preview?.count && !preview.options.length">
							本店暂无符合该职责的接收人，请先核对角色和督导管辖。
						</p>
						<p v-if="preview">
							本次将交接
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
import {
	api,
	reason,
	useList,
	roles,
	pending,
	unbound,
	type WorkRow,
	type Preview,
	type Kind,
} from '@/api/organization'
import '../org/management.scss'
const duties = [
	{ kind: 'ASSIGNEE', name: '执行任务', field: 'assigneeCount' },
	{ kind: 'REVIEWER', name: '复核任务', field: 'reviewerCount' },
	{ kind: 'PENDING_INSPECTION', name: '待确认巡查', field: 'pendingInspectionCount' },
] as const
const route = useRoute(),
	router = useRouter()
const keyword = ref(''),
	filter = ref(route.query.filter === 'unbound' ? 'unbound' : 'all')
const specific = computed(() => route.query.user || route.query.store)
function clear() {
	void router.replace('/member/handover')
}
const { data, reload, loading, error } = useList(() => api.work(), [] as WorkRow[])
const filtered = computed(() =>
	data.value.filter(
		p =>
			(!route.query.user || p.userId === route.query.user) &&
			(!route.query.store || p.storeId === route.query.store) &&
			(filter.value === 'all' || (filter.value === 'pending' ? pending(p) : unbound(p))) &&
			[p.name, p.storeName, p.storeId].some(v => v.includes(keyword.value.trim())),
	),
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
		if (!route.query.user || !route.query.store) return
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
		const result = await api.preview(row.storeId, row.userId, kind.value)
		if (request === sequence) preview.value = result
	} catch (e) {
		if (request === sequence) message.value = reason(e)
	} finally {
		if (request === sequence) fetching.value = false
	}
}
async function submit() {
	const row = person.value
	if (!row || !target.value || !preview.value?.count || busy.value) return
	busy.value = true
	try {
		const result = await api.transfer({
			source: row.userId,
			storeId: row.storeId,
			kind: kind.value,
			target: target.value,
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
	background: #f2f6ff;
	padding: 14px 16px;
	margin-bottom: 20px;
	border-radius: 8px;
}
p {
	line-height: 1.8;
	color: #56637c;
}
</style>
