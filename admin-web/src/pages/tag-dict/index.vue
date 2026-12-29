<template>
	<GcPage title="标签字典与规则" class="dictionary" v-loading="loading || updating">
		<template #suffix>
			<el-button :icon="Refresh" @click="reload">刷新</el-button>
			<template v-if="access.rules">
				<el-button :icon="Setting" :disabled="!rules" @click="editingRules = true">
					{{ access.editRules ? '规则配置' : '查看规则' }}
				</el-button>
			</template>
		</template>
		<template #pageContainer>
			<div class="workspace qc-panel">
				<div class="topline">
					<el-tabs v-if="access.tags" v-model="stream" class="streams" @tab-change="select('')">
						<el-tab-pane label="工作流 A · 门店记事" name="A" />
						<el-tab-pane label="工作流 B · 督导巡查" name="B" />
					</el-tabs>
					<p v-if="rules" class="summary">
						单店报损 {{ rules.loss_days }} 天 ≥ {{ rules.loss_count }} 次
						<span>
							每类上限 {{ rules.tag_limit }} · SOP {{ rules.sop_days }} 天 ≥
							{{ rules.sop_stores }} 店，累计 ≥ {{ rules.sop_count }} 次
						</span>
					</p>
				</div>
				<el-alert v-if="error || ruleError" type="error" :title="error || ruleError" :closable="false" />
				<div v-if="current" class="columns">
					<aside>
						<div class="section-label">
							一级类目
							<span>
								<el-icon><Lock /></el-icon>
								只读
							</span>
						</div>
						<button
							v-for="category in groups"
							:key="category.id"
							type="button"
							:aria-pressed="category.id === current.id"
							@click="select(category.id)"
						>
							<span>{{ category.name }}</span>
							<small>{{ enabled(category) }}</small>
						</button>
					</aside>
					<section>
						<header>
							<div>
								<h2>{{ current.name }}</h2>
								<p>
									已启用 {{ enabled(current)
									}}{{ rules ? ' / ' + rules.tag_limit : '' }} 个标签，含系统「其他」
								</p>
							</div>
							<el-button v-if="access.create" type="primary" :icon="Plus" @click="editor = {}">
								新增标签
							</el-button>
						</header>
						<div class="switcher">
							<el-radio-group v-model="panel" @change="notice = ''">
								<el-radio-button value="tags">二级标签</el-radio-button>
								<el-radio-button v-if="access.keywords" value="keywords">高频自由词</el-radio-button>
							</el-radio-group>
							<el-input
								v-if="panel === 'tags'"
								v-model="search"
								:prefix-icon="Search"
								clearable
								placeholder="搜索本类标签"
							/>
						</div>
						<el-alert v-if="notice" :title="notice" type="error" @close="notice = ''" />
						<div class="table-area">
							<el-table
								v-if="panel === 'tags'"
								max-height="max(300px, calc(100vh - 440px))"
								:data="items"
								row-key="id"
								empty-text="暂无匹配的二级标签"
							>
								<el-table-column label="排序" align="right" prop="sort_order" width="78" />
								<el-table-column label="标签名称" min-width="155">
									<template #default="{ row }">
										<strong>{{ row.name }}</strong>
										<el-tag v-if="row.counts_as_loss" type="warning" size="small">计入报损</el-tag>
										<el-tag
											v-if="row.is_default_other"
											disable-transitions
											type="info"
											size="small"
										>
											系统
										</el-tag>
									</template>
								</el-table-column>
								<el-table-column label="AI 识别提示" min-width="160" show-overflow-tooltip>
									<template #default="{ row }">{{ row.prompt_hint || '—' }}</template>
								</el-table-column>
								<el-table-column label="状态" width="110">
									<template #default="{ row }">
										<ActivationTag :active="row.status === 'ENABLED'" prefix="已" />
									</template>
								</el-table-column>
								<el-table-column
									v-if="access.update || access.status"
									label="操作"
									width="155"
									fixed="right"
								>
									<template #default="{ row }">
										<el-button
											v-if="access.update"
											link
											type="primary"
											@click="editor = { tag: row as Tag }"
										>
											编辑
										</el-button>
										<el-tooltip
											v-if="row.is_default_other"
											content="系统「其他」不可改名、停用或删除"
										>
											<span class="protected">
												<el-icon><Lock /></el-icon>
												受保护
											</span>
										</el-tooltip>
										<el-button
											v-else-if="access.status"
											link
											:type="row.status === 'ENABLED' ? 'danger' : 'primary'"
											@click="toggle(row as Tag)"
										>
											{{ row.status === 'ENABLED' ? '停用' : '启用' }}
										</el-button>
									</template>
								</el-table-column>
							</el-table>
							<KeywordList
								v-else
								:key="current.id"
								:category-id="current.id"
								@promote="keyword => (editor = { keyword })"
							/>
						</div>
						<p v-if="panel === 'tags'" class="note">
							排序值越小越靠前。停用后不再用于新识别，历史记录仍可查询。
						</p>
					</section>
				</div>
				<KeywordList
					v-else-if="!access.tags && access.keywords"
					:key="keywordVersion"
					@promote="keyword => (editor = { keyword })"
				/>
				<el-empty v-else-if="access.tags && !loading && !error" description="本工作流尚未初始化词典" />
			</div>
			<TagEditor
				v-if="editor && (current || editor.keyword)"
				v-bind="editor"
				:category="current"
				:limit="rules?.tag_limit"
				@close="editor = undefined"
				@saved="saved"
			/>
			<RulesDialog
				v-if="editingRules && rules"
				:rules="rules"
				:categories="categories"
				@close="editingRules = false"
				@saved="updateRules"
			/>
		</template>
	</GcPage>
</template>
<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Lock, Plus, Refresh, Search, Setting } from '@element-plus/icons-vue'
import ActivationTag from '@/components/ActivationTag.vue'
import GcPage from '@/components/custom-page/index.vue'

import {
	useDictionary,
	enabled,
	messageFor,
	type Category,
	type Keyword,
	type Rules,
	type Stream,
	type Tag,
} from '@/api/tag-dict'
import KeywordList from './KeywordList.vue'
import TagEditor from './TagEditor.vue'
import RulesDialog from './RulesDialog.vue'

const { dictionary, access } = useDictionary()
const keywordVersion = ref(0)
const categories = ref<Category[]>([])
const stream = ref<Stream>('A')
const selected = ref('')
const panel = ref<'tags' | 'keywords'>('tags')
const search = ref('')
const rules = ref<Rules>()
const loading = ref(false),
	updating = ref(false)
const error = ref(''),
	ruleError = ref(''),
	notice = ref('')
const editor = ref<{ tag?: Tag; keyword?: Keyword }>()
const editingRules = ref(false)
const groups = computed(() => categories.value.filter(c => c.workstream === stream.value))
const current = computed(() => groups.value.find(c => c.id === selected.value) ?? groups.value[0])
const items = computed(
	() =>
		current.value?.items.filter(item => item.name.toLowerCase().includes(search.value.trim().toLowerCase())) ?? [],
)
function select(id: string) {
	selected.value = id
	search.value = ''
	notice.value = ''
}
async function reload() {
	if (loading.value) return
	loading.value = true
	error.value = ''
	ruleError.value = ''
	notice.value = ''
	categories.value = []
	keywordVersion.value++
	const loadTags =
		access.tags &&
		dictionary
			.categories()
			.then(value => (categories.value = value))
			.catch(e => (error.value = messageFor(e)))
	const loadRules =
		access.rules &&
		dictionary
			.rules()
			.then(value => (rules.value = value))
			.catch(e => {
				rules.value = undefined
				ruleError.value = '规则加载失败，' + messageFor(e)
			})
	await Promise.all([loadTags, loadRules])
	loading.value = false
}
onMounted(reload)
function saved() {
	editor.value = undefined
	search.value = ''
	panel.value = 'tags'
	void reload()
}
function updateRules(value: Rules) {
	rules.value = value
	editingRules.value = false
	notice.value = ''
}
async function toggle(tag: Tag) {
	if (!access.status || updating.value || tag.is_default_other) return
	const disable = tag.status === 'ENABLED'
	if (
		disable &&
		!(await ElMessageBox.confirm('停用「' + tag.name + '」后，新识别将不再使用此标签，历史关联保留。', '停用标签', {
			confirmButtonText: '确认停用',
			cancelButtonText: '取消',
			type: 'warning',
		}).catch(() => false))
	)
		return
	updating.value = true
	notice.value = ''
	try {
		await dictionary.update(tag.id, { status: disable ? 'DISABLED' : 'ENABLED' })
		ElMessage.success(disable ? '已停用标签' : '已启用标签')
		await reload()
	} catch (e) {
		notice.value = messageFor(e)
	} finally {
		updating.value = false
	}
}
</script>
<style scoped lang="scss">
.workspace {
	display: flex;
	min-height: 0;
	flex-direction: column;
	gap: 14px;
}
.topline,
header,
.switcher,
.section-label,
aside button {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12px;
}
.topline {
	padding-top: 8px;
	flex-wrap: wrap;
}
.streams {
	min-width: 0;
	max-width: 100%;
}
.streams :deep(.el-tabs__header) {
	margin: 0;
}
.streams :deep(.el-tabs__item) {
	font-size: 15px;
	font-weight: 600;
}
.summary,
.note,
header p {
	font-size: 13px;
	color: var(--qc-muted);
	line-height: 1.6;
}
.summary span {
	border-left: 1px solid var(--qc-line);
	margin-left: 12px;
	padding-left: 12px;
}
.columns {
	min-height: 0;
	flex: 1;
	display: grid;
	grid-template-columns: 230px minmax(0, 1fr);
	gap: 24px;
}
aside {
	overflow: auto;
	border-right: 1px solid var(--qc-line);
	padding-right: 16px;
}
.section-label {
	padding: 12px 10px 18px;
	font-weight: 600;
}
.section-label span,
.protected {
	font-weight: 400;
	font-size: 12px;
	color: var(--qc-muted);
	display: inline-flex;
	align-items: center;
	gap: 4px;
}
aside button {
	width: 100%;
	border: 0;
	border-radius: 7px;
	margin-bottom: 6px;
	background: white;
	color: var(--qc-ink);
	cursor: pointer;
	padding: 13px;
	font: inherit;
	text-align: left;
}
aside button:hover {
	background: var(--qc-subtle);
}
aside button[aria-pressed='true'] {
	background: var(--qc-selected);
	color: var(--qc-action);
	font-weight: 600;
}
small {
	font-size: 12px;
	background: var(--qc-subtle);
	padding: 3px 7px;
	border-radius: 8px;
}
[aria-pressed='true'] small {
	background: white;
}
section {
	min-height: 0;
	display: flex;
	flex-direction: column;
	gap: 16px;
	padding-top: 8px;
}
h2 {
	font: var(--qc-type-section);
	margin-bottom: 6px;
}
.switcher .el-input {
	width: 220px;
}
.table-area {
	min-height: 0;
}
.protected,
strong + .el-tag {
	margin-left: 10px;
}

.switcher,
header {
	flex-wrap: wrap;
}
aside button:focus-visible {
	outline-offset: -3px;
}
@media (max-width: 960px) {
	.columns {
		grid-template-columns: minmax(0, 1fr);
		gap: 12px;
	}
	aside {
		border-right: 0;
		border-bottom: 1px solid var(--qc-line);
		padding: 0 0 8px;
	}
	aside button {
		display: inline-flex;
		width: auto;
		margin-right: 8px;
		max-width: 100%;
	}
	.summary span {
		display: block;
		border: none;
		padding: 0;
		margin: 0;
	}
}
</style>
