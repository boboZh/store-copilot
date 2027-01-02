<template>
	<el-button v-if="p.selection || p.access === 'SELECT_ROLE'" type="primary" :disabled="user.selecting" @click="open">
		{{ label || '选择角色' }} · {{ p.view_name || (p.view?.kind === 'TENANT' ? '全部获准范围' : '选择视角') }}
		<el-icon><ArrowDown /></el-icon>
	</el-button>
	<el-dialog v-model="visible" title="切换工作视角" width="min(550px,94vw)" append-to-body @closed="cancel">
		<div class="picker">
			<div class="row">
				<el-select v-model="grant" placeholder="选择角色" aria-label="角色" @change="reset">
					<el-option v-for="c in roles" :key="c.grant_id" :label="c.name" :value="c.grant_id" />
				</el-select>
				<el-button v-if="nextRole" :disabled="loading" @click="moreRoles">更多角色</el-button>
				<el-button
					v-if="role && role.grant_id !== p.selection?.grant_id"
					:disabled="user.selecting"
					@click="choose()"
				>
					只切角色
				</el-button>
			</div>
			<template v-if="role">
				<div class="row">
					<el-select v-model="purpose" aria-label="用途" @change="search">
						<el-option label="新建业务" value="NEW" />
						<el-option label="未结工作" value="OPEN" />
						<el-option label="历史查询" value="HISTORY" />
					</el-select>
					<el-input
						v-model="query"
						clearable
						placeholder="名称或门店编码"
						maxlength="100"
						@clear="search"
						@keyup.enter="search"
					/>
					<el-button @click="search">搜索</el-button>
				</div>
				<button v-if="role.can_use_tenant_view" class="all" @click="choose({ kind: 'TENANT' })">
					全部获准范围
				</button>
				<el-button v-if="trail.length" link @click="up">
					返回上级 · {{ trail[trail.length - 1]?.name }}
				</el-button>
				<section v-loading="loading" class="results">
					<div v-for="n in items" :key="n.id" class="node">
						<div>
							{{ n.name }}
							<small v-if="n.kind === 'STORE'">
								{{ n.store_code }} · {{ stages[n.lifecycle_stage] }}
							</small>
							<small v-if="n.effective_status !== 'ACTIVE'">
								{{ n.effective_status === 'ARCHIVED' ? '已归档' : '已停用' }}
							</small>
						</div>
						<el-button v-if="n.kind !== 'STORE'" link @click="down(n)">下级</el-button>
						<el-button
							type="primary"
							link
							:disabled="user.selecting"
							@click="choose({ kind: n.kind === 'STORE' ? 'STORE' : 'ORG', id: n.id })"
						>
							选择
						</el-button>
					</div>
					<p v-if="!items.length && !loading && !error">没有符合条件的节点</p>
				</section>
				<div class="row">
					<el-button :disabled="loading || !previous.length" @click="back">上一页</el-button>
					<el-button :disabled="loading || !next" @click="forward">下一页</el-button>
				</div>
			</template>
			<el-alert v-if="error" :title="error" type="warning" :closable="false" />
		</div>
	</el-dialog>
</template>
<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import { ArrowDown } from '@element-plus/icons-vue'
import userModule from '@/store/user.module'
import { readRoles, readNodes } from '@/utils/platform'
import { binding, type Choice, type DirectoryNode, type Purpose, type View } from '../../../shared/platform-v2'
import { stages } from '@/api/organization'
const user = userModule()
const p = computed(() => user.profile!.platform!)
const visible = ref(false),
	loading = ref(false),
	error = ref('')
const roles = ref<Choice[]>([]),
	nextRole = ref<string>(),
	grant = ref<string>()
const role = computed(() => roles.value.find(c => c.grant_id === grant.value))
const label = computed(
	() =>
		roles.value.find(c => c.grant_id === p.value.selection?.grant_id)?.name ??
		(p.value.selection ? '当前角色' : ''),
)
const items = ref<DirectoryNode[]>([]),
	trail = ref<DirectoryNode[]>([])
const next = ref<string>(),
	previous = ref<(string | undefined)[]>([]),
	cursor = ref<string>()
const query = ref(''),
	keyword = ref(''),
	purpose = ref<Purpose>('OPEN')
let generation = 0
function cancel() {
	generation++
	loading.value = false
	error.value = ''
}
async function moreRoles() {
	const seq = ++generation
	loading.value = true
	try {
		const page = await readRoles(p.value, nextRole.value)
		if (seq !== generation) return
		roles.value.push(...page.items)
		nextRole.value = page.next_cursor
		if (visible.value && grant.value && page.items.some(item => item.grant_id === grant.value)) reset()
	} catch {
		if (seq === generation) error.value = '角色加载失败，请重试'
	} finally {
		if (seq === generation) loading.value = false
	}
}
onMounted(() => {
	if (p.value.selection || p.value.access === 'SELECT_ROLE') void moreRoles()
})
async function open() {
	visible.value = true
	if (!roles.value.length) await moreRoles()
	grant.value = p.value.selection?.grant_id
	reset()
}
function reset() {
	query.value = ''
	search()
}
function search() {
	keyword.value = query.value.trim()
	trail.value = []
	void load()
}
function down(n: DirectoryNode) {
	trail.value.push(n)
	keyword.value = query.value = ''
	void load()
}
function up() {
	trail.value.pop()
	void load()
}
function forward() {
	if (next.value) void load(next.value, [...previous.value, cursor.value])
}
function back() {
	void load(previous.value[previous.value.length - 1], previous.value.slice(0, -1))
}
async function load(after?: string, history: (string | undefined)[] = []) {
	if (!role.value) return
	const seq = ++generation
	loading.value = true
	error.value = ''
	items.value = []
	next.value = undefined
	try {
		const page = await readNodes(p.value, {
			...binding(role.value),
			purpose: purpose.value,
			parent_id: trail.value[trail.value.length - 1]?.id,
			query: keyword.value || undefined,
			cursor: after,
		})
		if (seq !== generation) return
		items.value = page.items
		next.value = page.next_cursor
		previous.value = history
		cursor.value = after
	} catch {
		if (seq === generation) error.value = '无法加载本页，请重新搜索'
	} finally {
		if (seq === generation) loading.value = false
	}
}
async function choose(view?: View) {
	if (!role.value || user.selecting) return
	cancel()
	try {
		await user.selectView(role.value, view)
	} catch {
		error.value = '未能切换，请重新核对角色和范围'
	}
}
</script>
<style scoped>
.picker {
	display: grid;
	gap: 14px;
}
.row,
.node {
	display: flex;
	gap: 10px;
	align-items: center;
}
.row .el-select {
	min-width: 128px;
}
.node {
	padding: 13px 4px;
	border-bottom: 1px solid #e2ece9;
	color: #143d35;
}
.node div {
	flex: 1;
	overflow-wrap: anywhere;
}
small {
	display: block;
	margin-top: 4px;
	color: #627d74;
}
.results {
	min-height: 80px;
	max-height: 40vh;
	overflow: auto;
}
.all {
	background: #e3f7ef;
	color: #086759;
	font-weight: 600;
	text-align: left;
	padding: 14px;
	border: 0;
	border-radius: 10px;
	cursor: pointer;
}
</style>
