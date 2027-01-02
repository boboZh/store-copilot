<template>
	<GcPage class="management" title="组织与门店" :left-width="255" v-loading="loading">
		<template #suffix>
			<el-button @click="reload">刷新</el-button>
			<el-button v-if="canAddRegion" @click="openRegion()">新增区域</el-button>
			<el-button v-if="has('store.create') && data.regions.length" type="primary" @click="openStore()">
				新增门店
			</el-button>
		</template>
		<template #toolbar>
			<div class="tools">
				<el-alert v-if="error" :title="error" type="error" :closable="false" />
				<template v-if="has('store.read')">
					<el-input v-model="keyword" clearable placeholder="查找门店名称、编码或 ID" :prefix-icon="Search" />
					<el-select v-model="stage" clearable placeholder="全部生命周期">
						<el-option v-for="(name, code) in stages" :key="code" :label="name" :value="code" />
					</el-select>
					<el-select v-model="status" clearable placeholder="全部状态">
						<el-option label="启用" value="ACTIVE" />
						<el-option label="停用" value="DISABLED" />
					</el-select>
				</template>
				<span class="muted" v-if="has('store.create') && !data.regions.length">新建门店需先有可选区域</span>
			</div>
		</template>
		<template #left>
			<aside class="qc-panel">
				<button class="root" :class="{ current: !selected }" @click="selected = ''">
					全部可见门店
					<span>{{ data.stores.length }}</span>
				</button>
				<el-tree
					:data="tree"
					node-key="id"
					default-expand-all
					:expand-on-click-node="false"
					:indent="14"
					@node-click="(region: Region) => (selected = region.id)"
				>
					<template #default="{ data: node }">
						<div class="branch" :class="{ current: selected === node.id }">
							<span :title="labels.paths.get(node.id)">
								{{ labels.names.get(node.id) }}{{ node.status === 'DISABLED' ? ' · 停用' : '' }}
							</span>
							<el-button link type="primary" v-if="has('region.update')" @click.stop="openRegion(node)">
								编辑
							</el-button>
						</div>
					</template>
				</el-tree>
				<div v-if="selectedRegion" class="region-actions">
					<el-button link type="primary" v-if="has('region.create')" @click="openRegion()">
						新增子区域
					</el-button>
					<el-button link type="primary" v-if="has('region.status')" @click="toggle(selectedRegion)">
						{{ selectedRegion.status === 'ACTIVE' ? '停用' : '启用' }}
					</el-button>
					<el-button link type="danger" v-if="has('region.delete')" @click="removeRegion(selectedRegion)">
						删除区域
					</el-button>
				</div>
			</aside>
		</template>
		<RecordsTable v-if="has('store.read')" :rows="filtered">
			<el-table-column label="门店" min-width="172">
				<template #default="{ row }">
					<strong>{{ row.name }}</strong>
					<div class="muted">{{ row.store_code }}</div>
					<div class="muted">门店 ID {{ row.id }}</div>
				</template>
			</el-table-column>
			<el-table-column label="所属区域" min-width="135">
				<template #default="{ row }">{{ regionNames.get(row.region_id) || '区域名称不可见' }}</template>
			</el-table-column>
			<el-table-column label="生命周期" min-width="119">
				<template #default="{ row }">
					<el-tag effect="plain">{{ stages[(row as Store).lifecycle_stage] }}</el-tag>
				</template>
			</el-table-column>
			<el-table-column label="状态" width="100">
				<template #default="{ row }">
					<ActivationTag :active="row.status === 'ACTIVE'" />
				</template>
			</el-table-column>
			<el-table-column label="操作" min-width="288">
				<template #default="{ row }">
					<el-button link type="primary" v-if="has('store.update')" @click="openStore(row as Store)">
						编辑
					</el-button>
					<el-button link type="primary" v-if="has('store.status')" @click="toggle(row as Store)">
						{{ row.status === 'ACTIVE' ? '停用' : '启用' }}
					</el-button>
					<el-button
						link
						type="primary"
						v-if="data.regions.some(r => movable(row.id, r.id))"
						@click="openMove(row as Store)"
					>
						调区
					</el-button>
					<el-button
						v-if="
							has('store.default.read') &&
							row.status === 'ACTIVE' &&
							profile.stores.some(s => s.id === row.id)
						"
						link
						type="primary"
						@click="defaultsStore = row as Store"
					>
						默认责任人
					</el-button>
					<el-button v-if="has('grant.read')" link type="primary" @click="inspected = row as Store">
						人员角色
					</el-button>
				</template>
			</el-table-column>
		</RecordsTable>
		<el-empty v-else description="暂无查看门店的权限" />
		<GcDialog
			v-model="visible"
			:title="(editing ? '编辑' : '新增') + (mode === 'region' ? '区域' : '门店')"
			submit-text="保存"
			:loading="saving"
			:disabled="!valid"
			@ok="save"
		>
			<el-alert v-if="message" type="error" :title="message" :closable="false" />
			<el-form label-position="top">
				<el-form-item :label="mode === 'region' ? '区域名称' : '门店名称'" required>
					<el-input v-model="name" placeholder="请输入名称" />
				</el-form-item>
				<el-form-item :label="mode === 'region' ? '上级区域' : '所属区域'" :required="mode === 'store'">
					<span v-if="editing">{{ parent ? regionNames.get(parent) || '区域名称不可见' : '顶级区域' }}</span>
					<el-select
						v-else
						v-model="parent"
						filterable
						:clearable="mode === 'region' && profile.tenant_scope"
						:placeholder="mode === 'region' && profile.tenant_scope ? '顶级区域' : '请选择区域'"
					>
						<el-option
							v-for="item in data.regions"
							:key="item.id"
							:value="item.id"
							:label="regionNames.get(item.id)"
						/>
					</el-select>
				</el-form-item>
				<el-form-item v-if="mode === 'region'" label="排序">
					<el-input-number v-model="sort" :min="0" :precision="0" :max="2147483647" />
				</el-form-item>
				<template v-else>
					<el-form-item label="门店编码" required><el-input v-model="code" /></el-form-item>
					<el-form-item label="生命周期">
						<el-radio-group v-model="life">
							<el-radio v-for="(label, value) in stages" :key="value" :value="value">
								{{ label }}
							</el-radio>
						</el-radio-group>
					</el-form-item>
				</template>
				<el-form-item v-if="!editing" label="状态">
					<el-radio-group v-model="active">
						<el-radio value="ACTIVE">启用</el-radio>
						<el-radio value="DISABLED">停用</el-radio>
					</el-radio-group>
				</el-form-item>
			</el-form>
		</GcDialog>
		<GcDialog
			v-model="moving"
			title="调整门店所属区域"
			:loading="saving"
			:disabled="!destinations.some(r => r.id === destination)"
			submit-text="确认调区"
			@ok="move"
		>
			<el-alert v-if="message" type="error" :title="message" :closable="false" />
			<p>
				{{ movingStore?.name }}（{{ movingStore?.store_code }}） · 当前区域
				{{ regionNames.get(movingStore?.region_id || '') }}
			</p>
			<p>调区后，按区域授权的成员可访问的门店会随之变化。</p>
			<el-select v-model="destination" filterable placeholder="请选择目标区域">
				<el-option
					v-for="r in destinations"
					:key="r.id"
					:label="regionNames.get(r.id) + (r.status === 'DISABLED' ? '（停用）' : '')"
					:value="r.id"
				/>
			</el-select>
		</GcDialog>
		<DefaultsDialog v-if="defaultsStore" :store="defaultsStore" @close="defaultsStore = undefined" />
		<ScopeDialog v-if="inspected" :store="inspected" @close="inspected = undefined" />
	</GcPage>
</template>
<script setup lang="ts">
import { computed, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Search } from '@element-plus/icons-vue'
import ActivationTag from '@/components/ActivationTag.vue'
import GcPage from '@/components/custom-page/index.vue'
import GcDialog from '@/components/custom-dialog/index.vue'
import userModule from '@/store/user.module'
import { identity } from '@/utils/identity'
import { regionTree, canCreateRegion, canMove } from './scope-changes'
import { regionLabels } from '../role/access'
import { legacyOrganization } from '@/api/legacy-organization'
import { reason, useList, stages, type Region, type Store, type Status } from '@/api/organization'
import DefaultsDialog from './DefaultsDialog.vue'
import ScopeDialog from './ScopeDialog.vue'
import RecordsTable from './RecordsTable.vue'
import './management.scss'

const profile = userModule().profile!
const api = legacyOrganization(profile)
const has = (op: string) => profile.permissions.includes(op)
const defaultsStore = ref<Store>()
const inspected = ref<Store>()
const { data, loading, error, reload } = useList(
	async () => {
		const [regions, stores] = await Promise.all([
			has('region.read') ? api.regions() : [],
			has('store.read') ? api.stores() : [],
		])
		return { regions, stores }
	},
	{ regions: [] as Region[], stores: [] as Store[] },
)
const tree = computed(() => regionTree(data.value.regions))
const canAddRegion = computed(() => canCreateRegion(profile.permissions, profile.tenant_scope, data.value.regions))
const destinations = computed(() =>
	data.value.regions.filter(r => movingStore.value && movable(movingStore.value.id, r.id)),
)
function movable(source: string, target: string) {
	return canMove(profile.permissions, data.value.stores, data.value.regions, source, target)
}
const labels = computed(() => regionLabels(data.value.regions))
const regionNames = computed(() => labels.value.paths)
const selected = ref(''),
	keyword = ref(''),
	stage = ref(''),
	status = ref('')
const selectedRegion = computed(() => data.value.regions.find(r => r.id === selected.value))
const filtered = computed(() => {
	const root = selectedRegion.value
	const ids = new Set(data.value.regions.filter(r => !root || r.path.startsWith(root.path)).map(r => r.id))
	return data.value.stores.filter(
		s =>
			(!root || ids.has(s.region_id)) &&
			(!stage.value || stage.value === s.lifecycle_stage) &&
			(!status.value || status.value === s.status) &&
			[s.name, s.store_code, s.id].some(v => v.toLowerCase().includes(keyword.value.trim().toLowerCase())),
	)
})
const mode = ref<'region' | 'store'>('region'),
	editing = ref(''),
	visible = ref(false)
const name = ref(''),
	parent = ref(''),
	code = ref(''),
	sort = ref(0),
	active = ref<Status>('ACTIVE'),
	life = ref<Store['lifecycle_stage']>('PREPARING')
const message = ref(''),
	saving = ref(false)
const valid = computed(
	() =>
		!!name.value.trim() &&
		(!!editing.value ||
			(mode.value === 'region' && !parent.value && profile.tenant_scope) ||
			data.value.regions.some(r => r.id === parent.value)) &&
		(mode.value === 'region' ? Number.isInteger(sort.value) : !!parent.value && !!code.value.trim()),
)
function openRegion(r?: Region) {
	mode.value = 'region'
	editing.value = r?.id || ''
	name.value = r?.name || ''
	parent.value = r ? r.parent_id || '' : selectedRegion.value?.id || ''
	sort.value = r?.sort_order ?? 0
	active.value = r?.status || 'ACTIVE'
	message.value = ''
	visible.value = true
}
function openStore(s?: Store) {
	mode.value = 'store'
	editing.value = s?.id || ''
	name.value = s?.name || ''
	parent.value = s?.region_id || selectedRegion.value?.id || ''
	code.value = s?.store_code || ''
	life.value = s?.lifecycle_stage || 'PREPARING'
	active.value = s?.status || 'ACTIVE'
	message.value = ''
	visible.value = true
}
async function save() {
	if (!valid.value || saving.value) return
	saving.value = true
	const base = { name: name.value.trim(), ...(editing.value ? {} : { status: active.value }) }
	try {
		let notice = '已保存'
		if (mode.value === 'region') {
			const result = await api.save(
				'regions',
				{ ...base, sort_order: sort.value, ...(editing.value ? {} : { parent_id: parent.value || null }) },
				editing.value,
			)
			const assigned = result.data.data.name
			if (assigned && assigned !== base.name) notice = '同级区域重名，已保存为「' + assigned + '」'
		} else
			await api.save(
				'stores',
				{
					...base,
					...(editing.value ? {} : { region_id: parent.value }),
					store_code: code.value.trim(),
					lifecycle_stage: life.value,
				},
				editing.value,
			)
		visible.value = false
		ElMessage.success(notice)
		if (editing.value) await reload()
		else identity.reload('org')
	} catch (e) {
		message.value = reason(e)
	} finally {
		saving.value = false
	}
}
async function toggle(row: Region | Store) {
	const disable = row.status === 'ACTIVE'
	const action = disable ? '停用' : '启用'
	const store = 'store_code' in row
	const label = store ? row.name + '（' + row.store_code + '）' : regionNames.value.get(row.id)
	if (
		!(await ElMessageBox.confirm(
			'确认' + action + '「' + label + '」？此操作会影响门店访问权限。',
			action + (store ? '门店' : '区域'),
			{ type: 'warning' },
		).catch(() => false))
	)
		return
	try {
		await api.setStatus(store ? 'stores' : 'regions', row.id, disable ? 'DISABLED' : 'ACTIVE')
		identity.reload('org')
	} catch (e) {
		ElMessage.error(reason(e))
	}
}
const moving = ref(false)
const movingStore = ref<Store>()
const destination = ref('')
function openMove(row: Store) {
	movingStore.value = row
	destination.value = ''
	message.value = ''
	moving.value = true
}
async function move() {
	const row = movingStore.value
	if (!row || saving.value || !movable(row.id, destination.value)) return
	saving.value = true
	try {
		await api.moveStore(row.id, destination.value)
		moving.value = false
		ElMessage.success('已调整所属区域')
		identity.reload('org')
	} catch (e) {
		message.value = reason(e)
	} finally {
		saving.value = false
	}
}
async function removeRegion(r: Region) {
	if (
		!(await ElMessageBox.confirm(
			'确认删除区域「' + regionNames.value.get(r.id) + '」？仅可删除空区域。',
			'删除区域',
			{
				type: 'warning',
				confirmButtonText: '删除',
				cancelButtonText: '取消',
			},
		).catch(() => false))
	)
		return
	try {
		await api.removeRegion(r.id)
		selected.value = ''
		identity.reload('org')
	} catch (e) {
		ElMessage.error(reason(e))
	}
}
</script>
<style scoped>
aside {
	overflow: auto;
	max-height: max(250px, calc(100vh - 256px));
	padding: 12px;
}
.root,
.branch {
	display: flex;
	justify-content: space-between;
	align-items: center;
	min-width: 0;
	flex: 1;
	gap: 4px;
	padding: 0 8px;
}
.root {
	width: 100%;
	font-weight: 600;
	border: 0;
	cursor: pointer;
	border-radius: 6px;
	background: white;
	min-height: 40px;
	color: var(--qc-ink);
}
.branch {
	line-height: 22px;
	padding-block: 4px;
}
.branch span {
	white-space: normal;
	overflow-wrap: anywhere;
}
.current {
	font-weight: 600;
	border-radius: var(--qc-radius-small);
	color: var(--qc-action);
	background: var(--qc-selected);
}
.branch,
:deep(.el-tree-node__content) {
	min-height: 36px;
	height: auto;
}
.region-actions {
	display: flex;
	justify-content: space-between;
	flex-wrap: wrap;
	padding: 12px 0 0;
	border-top: 1px solid var(--qc-line);
}
</style>
