<template>
	<GcPage class="management" title="人员与角色" v-loading="loading">
		<template #suffix>
			<el-button @click="reload">刷新</el-button>
			<GcAuth permission="work:handover">
				<el-button @click="$router.push('/member/handover')">工作交接</el-button>
			</GcAuth>
			<el-button type="primary" @click="open()">绑定成员</el-button>
		</template>
		<template #toolbar>
			<div class="tools">
				<el-alert v-if="error" type="error" :title="error" :closable="false" />
				<el-input v-model="keyword" clearable placeholder="搜索姓名或门店" :prefix-icon="Search" />
				<el-select v-model="store" filterable clearable placeholder="全部门店">
					<el-option
						v-for="s in data.stores"
						:key="s.id"
						:label="s.name + ' · ' + s.store_code"
						:value="s.id"
					/>
				</el-select>
				<el-select v-model="role" clearable placeholder="全部角色">
					<el-option v-for="(name, key) in roles" :key="key" :label="name" :value="key" />
				</el-select>
				<el-select v-model="status" clearable placeholder="全部状态">
					<el-option label="在职" value="ACTIVE" />
					<el-option label="停用" value="DISABLED" />
				</el-select>
			</div>
		</template>
		<RecordsTable :rows="filtered">
			<el-table-column label="成员" min-width="155">
				<template #default="{ row }">
					<strong>{{ row.user_name_snapshot }}</strong>
					<div class="muted" :title="row.user_id">账号尾号 {{ row.user_id.slice(-6) }}</div>
				</template>
			</el-table-column>
			<el-table-column label="门店" min-width="150">
				<template #default="{ row }">{{ names.get(row.store_id) }}</template>
			</el-table-column>
			<el-table-column label="角色" width="115">
				<template #default="{ row }">{{ roles[(row as Binding).role_code] }}</template>
			</el-table-column>
			<el-table-column label="状态" width="105">
				<template #default="{ row }">
					<el-tag :type="row.status === 'ACTIVE' ? 'success' : 'info'">
						{{ row.status === 'ACTIVE' ? '在职' : '停用' }}
					</el-tag>
				</template>
			</el-table-column>
			<el-table-column label="操作" width="212">
				<template #default="{ row }">
					<el-button
						:type="row.status === 'ACTIVE' ? 'danger' : 'primary'"
						link
						@click="toggle(row as Binding)"
					>
						{{ row.status === 'ACTIVE' ? '停用' : '启用' }}
					</el-button>
					<GcAuth permission="work:handover">
						<el-button
							type="primary"
							link
							@click="
								$router.push({
									path: '/member/handover',
									query: { user: row.user_id, store: row.store_id },
								})
							"
						>
							工作交接
						</el-button>
					</GcAuth>
				</template>
			</el-table-column>
		</RecordsTable>
		<GcDialog
			v-model="visible"
			title="绑定成员"
			:disabled="!userId || !storeId"
			:loading="saving"
			submit-text="保存"
			@ok="save"
		>
			<el-alert v-if="message" type="error" :title="message" :closable="false" />
			<el-form label-position="top">
				<el-form-item label="已有企业成员" required>
					<el-select
						v-model="userId"
						filterable
						remote
						clearable
						:remote-method="search"
						:loading="searching"
						placeholder="输入姓名、手机号或后四位"
						no-data-text="未找到在职成员"
					>
						<el-option
							v-for="m in results"
							:key="m.user_id"
							:value="m.user_id"
							:label="m.name + ' · ' + m.user_id.slice(-6)"
						/>
						<template v-if="cursor" #footer>
							<el-button link type="primary" @click="findMore">加载更多</el-button>
						</template>
					</el-select>
				</el-form-item>
				<el-form-item label="门店" required>
					<el-select v-model="storeId" filterable placeholder="选择门店">
						<el-option
							v-for="s in data.stores"
							:key="s.id"
							:disabled="s.status !== 'ACTIVE'"
							:label="names.get(s.id)"
							:value="s.id"
						/>
					</el-select>
				</el-form-item>
				<el-form-item label="角色" required>
					<el-select v-model="roleCode">
						<el-option v-for="(name, key) in roles" :key="key" :label="name" :value="key" />
					</el-select>
				</el-form-item>
				<p class="muted">每家门店最多一位在职店长。调店或停用不会自动移交工作。</p>
			</el-form>
		</GcDialog>
	</GcPage>
</template>
<script setup lang="ts">
import { memberKeyword } from '@/utils/iam'
import { computed, ref } from 'vue'
import { useRoute } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Search } from '@element-plus/icons-vue'
import GcPage from '@/components/custom-page/index.vue'
import GcAuth from '@/components/custom-auth/index.vue'
import GcDialog from '@/components/custom-dialog/index.vue'
import RecordsTable from '../org/RecordsTable.vue'
import { api, reason, roles, useList, type Member, type Store, type Binding } from '@/api/organization'
import '../org/management.scss'
const route = useRoute()
const { data, reload, loading, error } = useList(
	async () => {
		const [stores, bindings] = await Promise.all([api.stores(), api.bindings()])
		return { stores, bindings }
	},
	{ stores: [] as Store[], bindings: [] as Binding[] },
)
const names = computed(() => new Map(data.value.stores.map(s => [s.id, s.name + ' · ' + s.store_code])))
const store = ref(String(route.query.store || '')),
	keyword = ref(''),
	role = ref(''),
	status = ref('')
const filtered = computed(() =>
	data.value.bindings.filter(
		b =>
			(!store.value || b.store_id === store.value) &&
			(!role.value || b.role_code === role.value) &&
			(!status.value || b.status === status.value) &&
			[b.user_name_snapshot, names.value.get(b.store_id) || ''].some(s => s.includes(keyword.value.trim())),
	),
)
const visible = ref(false),
	userId = ref(''),
	storeId = ref(''),
	roleCode = ref<Binding['role_code']>('STAFF')
const saving = ref(false),
	message = ref(''),
	searching = ref(false),
	results = ref<Member[]>([])
const cursor = ref<string | null>(null)
let query = '',
	sequence = 0
function open() {
	sequence++
	results.value = []
	cursor.value = null
	searching.value = false
	message.value = ''
	userId.value = ''
	storeId.value = store.value || ''
	roleCode.value = 'STAFF'
	visible.value = true
}
function search(value: string) {
	if (value.trim()) userId.value = ''
	query = ''
	cursor.value = null
	results.value = []
	sequence++
	searching.value = false
	message.value = ''
	try {
		query = memberKeyword(value)
	} catch {
		message.value = '请输入完整手机号或末四位'
		return
	}
	if (query) void findMore()
}
async function findMore() {
	const current = ++sequence
	searching.value = true
	message.value = ''
	try {
		const page = await api.members(query, cursor.value || undefined)
		if (sequence !== current) return
		results.value.push(...page.items)
		cursor.value = page.next_cursor
	} catch (e) {
		if (sequence === current) message.value = reason(e)
	} finally {
		if (sequence === current) searching.value = false
	}
}
async function save() {
	if (saving.value || !userId.value || !storeId.value) return
	saving.value = true
	try {
		const binding = { store_id: storeId.value, role_code: roleCode.value }
		await api.save('user-store-roles', { ...binding, user_id: userId.value, status: 'ACTIVE' })
		visible.value = false
		ElMessage.success('已保存角色绑定')
		await reload()
	} catch (e) {
		message.value = reason(e)
	} finally {
		saving.value = false
	}
}
async function toggle(row: Binding) {
	const disable = row.status === 'ACTIVE'
	const action = disable ? '停用' : '启用'
	if (
		!(await ElMessageBox.confirm(
			action +
				' ' +
				row.user_name_snapshot +
				' 在 ' +
				names.value.get(row.store_id) +
				' 的' +
				roles[row.role_code] +
				'角色？' +
				(disable ? '未结事项需另行交接。' : ''),
			action + '角色',
			{ confirmButtonText: action, cancelButtonText: '取消' },
		).catch(() => false))
	)
		return
	try {
		await api.save('user-store-roles', { status: disable ? 'DISABLED' : 'ACTIVE' }, row.id)
		await reload()
	} catch (e) {
		ElMessage.error(reason(e))
	}
}
</script>
