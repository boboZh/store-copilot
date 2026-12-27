<template>
	<GcPage class="management" title="组织与门店" :left-width="255" v-loading="loading">
		<template #suffix>
			<el-button @click="reload">刷新</el-button>
			<el-button @click="openRegion()">新增区域</el-button>
			<el-button type="primary" @click="openStore()">新增门店</el-button>
		</template>
		<template #toolbar>
			<div class="tools">
				<el-alert v-if="error" :title="error" type="error" :closable="false" />
				<el-input v-model="keyword" clearable placeholder="查找门店名称、编码或 ID" :prefix-icon="Search" />
				<el-select v-model="stage" clearable placeholder="全部生命周期">
					<el-option v-for="(name, code) in stages" :key="code" :label="name" :value="code" />
				</el-select>
				<el-select v-model="status" clearable placeholder="全部状态">
					<el-option label="启用" value="ACTIVE" />
					<el-option label="停用" value="DISABLED" />
				</el-select>
				<el-button class="push" @click="scopes = true">督导管辖</el-button>
			</div>
		</template>
		<template #left>
			<aside>
				<button class="root" :class="{ current: !selected }" @click="selected = ''">
					全部区域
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
							<span :title="node.name">
								{{ node.name }}{{ node.status === 'DISABLED' ? ' · 停用' : '' }}
							</span>
							<el-button link type="primary" @click.stop="openRegion(node)">编辑</el-button>
						</div>
					</template>
				</el-tree>
				<div v-if="selectedRegion" class="region-actions">
					<el-button link type="primary" @click="openRegion()">新增子区域</el-button>
					<el-button link type="primary" @click="toggle(selectedRegion)">
						{{ selectedRegion.status === 'ACTIVE' ? '停用' : '启用' }}
					</el-button>
					<el-button link type="danger" @click="removeRegion(selectedRegion)">删除区域</el-button>
				</div>
			</aside>
		</template>
		<RecordsTable :rows="filtered">
			<el-table-column label="门店" min-width="172">
				<template #default="{ row }">
					<strong>{{ row.name }}</strong>
					<div class="muted">{{ row.store_code }}</div>
					<div class="muted">门店 ID {{ row.id }}</div>
				</template>
			</el-table-column>
			<el-table-column label="所属区域" min-width="135">
				<template #default="{ row }">{{ regionNames.get(row.region_id) }}</template>
			</el-table-column>
			<el-table-column label="生命周期" min-width="119">
				<template #default="{ row }">
					<el-tag effect="plain">{{ stages[(row as Store).lifecycle_stage] }}</el-tag>
				</template>
			</el-table-column>
			<el-table-column label="状态" width="90">
				<template #default="{ row }">
					<el-tag :type="row.status === 'ACTIVE' ? 'success' : 'info'">
						{{ row.status === 'ACTIVE' ? '启用' : '停用' }}
					</el-tag>
				</template>
			</el-table-column>
			<el-table-column label="操作" width="223">
				<template #default="{ row }">
					<el-button link type="primary" @click="openStore(row as Store)">编辑</el-button>
					<el-button link type="primary" @click="toggle(row as Store)">
						{{ row.status === 'ACTIVE' ? '停用' : '启用' }}
					</el-button>
					<el-button link type="primary" @click="openMove(row as Store)">调区</el-button>
					<GcAuth permission="member:manage">
						<el-button
							link
							type="primary"
							@click="$router.push({ path: '/member', query: { store: row.id } })"
						>
							人员角色
						</el-button>
					</GcAuth>
				</template>
			</el-table-column>
		</RecordsTable>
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
					<span v-if="editing">{{ parent ? regionNames.get(parent) : '顶级区域' }}</span>
					<el-select
						v-else
						v-model="parent"
						filterable
						:clearable="mode === 'region'"
						:placeholder="mode === 'region' ? '顶级区域' : '请选择区域'"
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
			:disabled="!destination || destination === movingStore?.region_id"
			submit-text="确认调区"
			@ok="move"
		>
			<el-alert v-if="message" type="error" :title="message" :closable="false" />
			<p>
				{{ movingStore?.name }}（{{ movingStore?.store_code }}） · 当前区域
				{{ regionNames.get(movingStore?.region_id || '') }}
			</p>
			<p>调整后，按区域管辖的督导可访问的门店将随之变化。</p>
			<el-select v-model="destination" filterable placeholder="请选择目标区域">
				<el-option
					v-for="r in data.regions"
					:key="r.id"
					:label="regionNames.get(r.id) + (r.status === 'DISABLED' ? '（停用）' : '')"
					:value="r.id"
				/>
			</el-select>
		</GcDialog>
		<ScopeDialog
			v-if="scopes"
			:regions="data.regions"
			:stores="data.stores"
			:region-names="regionNames"
			@close="scopes = false"
		/>
	</GcPage>
</template>
<script setup lang="ts">
import { computed, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Search } from '@element-plus/icons-vue'
import GcPage from '@/components/custom-page/index.vue'
import GcDialog from '@/components/custom-dialog/index.vue'
import GcAuth from '@/components/custom-auth/index.vue'
import { api, reason, useList, stages, type Region, type Store, type Status } from '@/api/organization'
import ScopeDialog from './ScopeDialog.vue'
import RecordsTable from './RecordsTable.vue'
import './management.scss'

const { data, loading, error, reload } = useList(
	async () => {
		const [regions, stores] = await Promise.all([api.regions(), api.stores()])
		return { regions, stores }
	},
	{ regions: [] as Region[], stores: [] as Store[] },
)
type Branch = Region & { children: Branch[] }
const tree = computed(() => {
	const nodes = new Map<string, Branch>()
	for (const region of [...data.value.regions].sort(
		(a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name, 'zh'),
	))
		nodes.set(region.id, { ...region, children: [] })
	const roots: Branch[] = []
	for (const node of nodes.values()) {
		const parent = node.parent_id && nodes.get(node.parent_id)
		if (parent) parent.children.push(node)
		else roots.push(node)
	}
	return roots
})
const regionNames = computed(() => {
	// Older data may contain identical sibling names.
	const counts = new Map<string, number>()
	const key = (r: Region) => JSON.stringify([r.parent_id, r.name])
	for (const r of data.value.regions) counts.set(key(r), (counts.get(key(r)) || 0) + 1)
	const labels = new Map(
		data.value.regions.map(r => [r.id, counts.get(key(r)) === 1 ? r.name : r.name + ' · ' + r.id]),
	)
	return new Map(
		data.value.regions.map(r => [
			r.id,
			r.path
				.split('/')
				.filter(Boolean)
				.map(id => labels.get(id))
				.filter(Boolean)
				.join(' / ') || r.name,
		]),
	)
})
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
			ids.has(s.region_id) &&
			(!stage.value || stage.value === s.lifecycle_stage) &&
			(!status.value || status.value === s.status) &&
			[s.name, s.store_code, s.id].some(v => v.toLowerCase().includes(keyword.value.trim().toLowerCase())),
	)
})
const mode = ref<'region' | 'store'>('region'),
	editing = ref(''),
	visible = ref(false),
	scopes = ref(false)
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
			if (assigned !== base.name) notice = '同级区域重名，已保存为「' + assigned + '」'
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
		await reload()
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
		await reload()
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
	if (!row || saving.value || !destination.value || destination.value === row.region_id) return
	saving.value = true
	try {
		await api.moveStore(row.id, destination.value)
		moving.value = false
		ElMessage.success('已调整所属区域')
		await reload()
	} catch (e) {
		message.value = reason(e)
	} finally {
		saving.value = false
	}
}
async function removeRegion(r: Region) {
	if (
		!(await ElMessageBox.confirm('确认删除区域「' + r.name + '」？仅可删除空区域。', '删除区域', {
			type: 'warning',
			confirmButtonText: '删除',
			cancelButtonText: '取消',
		}).catch(() => false))
	)
		return
	try {
		await api.remove('regions', r.id)
		selected.value = ''
		await reload()
	} catch (e) {
		ElMessage.error(reason(e))
	}
}
</script>
<style scoped>
aside {
	height: 100%;
	overflow: auto;
	border-right: 1px solid #e9edf5;
	padding-right: 12px;
	margin-right: 10px;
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
	height: 38px;
}
.branch span {
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
}
.current {
	color: #355fdb;
	background: #edf2ff;
}
.branch,
:deep(.el-tree-node__content) {
	height: 36px;
}
.region-actions {
	display: flex;
	justify-content: space-between;
	padding: 14px 6px;
	border-top: 1px solid #ebedf5;
}
</style>
