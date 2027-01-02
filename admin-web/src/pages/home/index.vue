<template>
	<GcPage class="dashboard" title="工作台" :subheading="user.profile?.display_name" v-loading="loading">
		<template #suffix>
			<el-button :icon="Refresh" :disabled="!user.profile?.current_role_id" @click="reload">刷新</el-button>
		</template>
		<template #pageContainer>
			<main>
				<section v-if="cards.length" class="metrics">
					<article class="qc-panel" v-for="card in cards" :key="card.label">
						<el-icon :class="card.tone"><component :is="card.icon" /></el-icon>
						<div>
							<span>{{ card.label }}</span>
							<strong v-if="card.value != null">{{ card.value }}</strong>
							<span v-else class="feedback">{{ loading ? '加载中…' : '加载失败' }}</span>
						</div>
					</article>
				</section>
				<section v-if="links.length" class="qc-panel">
					<h2>快捷入口</h2>
					<div class="links">
						<router-link v-for="link in links" :key="link.path" :to="link.path">
							<el-icon><component :is="link.icon" /></el-icon>
							{{ link.title }}
							<el-icon class="arrow"><ArrowRight /></el-icon>
						</router-link>
					</div>
				</section>
				<GcAuth permission="handover.preview">
					<section class="qc-panel handovers">
						<div class="heading">
							<img src="@/assets/images/xiaoqing.png" alt="" />
							<div>
								<h2>
									{{ user.profile?.platform ? '未结工作汇总' : '无绑定待交接' }}
									<span v-if="!user.profile?.platform && !loading && !failed">
										{{ alerts.length }}
									</span>
								</h2>
								<template v-if="user.profile?.platform">
									<p v-if="!loading && !failed">
										执行任务 {{ total.assignee }} · 复核任务 {{ total.reviewer }} · 待确认巡查
										{{ total.inspection }}
									</p>
								</template>
								<p v-else>
									以下人员在对应门店没有有效角色，但仍有未结事项。请核对离职、调店或换区情况。
								</p>
							</div>
							<router-link
								:to="user.profile?.platform ? '/member/handover' : '/member/handover?filter=unbound'"
							>
								查看全部
							</router-link>
						</div>
						<el-alert v-if="failed" title="交接提醒加载失败，请刷新重试" type="error" :closable="false" />
						<el-table v-else-if="!loading" :data="alerts.slice(0, 6)" empty-text="暂无需要核对的交接">
							<el-table-column min-width="108" label="成员" prop="name" />
							<el-table-column label="门店" min-width="190">
								<template #default="{ row }">
									{{ row.storeName }}
									<div class="store-id">门店 ID {{ row.storeId }}</div>
								</template>
							</el-table-column>
							<el-table-column label="执行任务" align="right" min-width="100" prop="assigneeCount" />
							<el-table-column label="复核任务" align="right" min-width="100" prop="reviewerCount" />
							<el-table-column
								label="待确认巡查"
								align="right"
								min-width="100"
								prop="pendingInspectionCount"
							/>
							<el-table-column label="操作" width="100">
								<template #default="{ row }">
									<router-link
										:to="{
											path: '/member/handover',
											query: { membership: row.membershipId, store: row.storeId },
										}"
									>
										去交接
									</router-link>
								</template>
							</el-table-column>
						</el-table>
					</section>
				</GcAuth>
				<section v-if="!cards.length && !links.length" class="heading">
					<img src="@/assets/images/xiaoqing.png" alt="" />
					<h2>{{ emptyMessage }}</h2>
				</section>
			</main>
		</template>
	</GcPage>
</template>
<script setup lang="ts">
import { computed, ref, onMounted } from 'vue'
import { ArrowRight, Shop, User, PriceTag, Refresh } from '@element-plus/icons-vue'
import { entryIcon } from '@/layout/entry-icon'
import GcPage from '@/components/custom-page/index.vue'
import GcAuth from '@/components/custom-auth/index.vue'
import userModule from '@/store/user.module'
import { managementEntries, available } from '@/utils/entries'
import { workTotals, loadDashboard, type WorkRow } from './dashboard'
import { organization } from '@/api/organization'
const user = userModule()
const emptyMessage = computed(() => {
	const p = user.profile
	if (p?.access === 'NONE') return '暂无产品访问资格，请联系企业管理员'
	if (p?.access === 'BASIC') return '已进入工作台，请联系管理员分配角色'
	if (p?.access === 'SELECT_VIEW') return '请从右上角选择工作视角'
	if (!p?.current_role_id) return '请从右上角选择一个角色进入工作台'
	return '当前角色暂无可查看的管理内容'
})
const allowed = (permission: string) => user.permissions.includes(permission)
const stores = ref<number>(),
	members = ref<number>(),
	tags = ref<number>(),
	alerts = ref<WorkRow[]>([])
const total = computed(() => workTotals(alerts.value))
const loading = ref(false),
	failed = ref(false)
const cards = computed(() =>
	[
		{ label: '门店总数', icon: Shop, value: stores.value, tone: 'store', permission: 'store.read' },
		{ label: '已授权人数', icon: User, value: members.value, tone: 'member', permission: 'grant.read' },
		{ label: '启用标签数', icon: PriceTag, value: tags.value, tone: 'tag', permission: 'tag.read' },
	].filter(item => allowed(item.permission)),
)
const links = computed(() =>
	managementEntries
		.filter(entry => available(entry, user.permissions, user.profile?.tenant_scope))
		.map(entry => ({
			...entry,
			icon: entryIcon(entry.path),
		})),
)
async function reload() {
	const p = user.profile
	if (loading.value || !p?.current_role_id || p.access === 'SELECT_VIEW') return
	loading.value = true
	failed.value = false
	stores.value = members.value = tags.value = undefined
	alerts.value = []
	const data = await loadDashboard(p.permissions, organization(p).get, !!p.platform)
	if (user.profile?.session_ref === p.session_ref && user.profile.context_version === p.context_version) {
		stores.value = data.stores
		members.value = data.members
		tags.value = data.tags
		alerts.value = data.alerts ?? []
		failed.value = !data.alerts
	}
	loading.value = false
}
onMounted(reload)
</script>
<style scoped>
main,
.metrics,
.links {
	display: grid;
	grid-template-columns: minmax(0, 1fr);
	gap: 16px;
}
.metrics,
.links {
	grid-template-columns: repeat(auto-fit, minmax(min(100%, 176px), 1fr));
}
article,
.links a,
.heading {
	display: flex;
	align-items: center;
	gap: 12px;
}
article {
	flex-direction: row-reverse;
	justify-content: space-between;
	align-items: flex-start;
}
article .el-icon {
	font-size: 22px;
	width: 40px;
	height: 40px;
	border-radius: var(--qc-radius-control);
}
.store {
	color: var(--qc-action);
	background: var(--qc-selected);
}
.member {
	color: var(--qc-info);
	background: var(--qc-info-bg);
}
.tag {
	color: var(--qc-warning);
	background: var(--qc-warning-bg);
}
article span,
p {
	color: var(--qc-muted);
	font: var(--qc-type-table);
}
article strong,
.feedback {
	display: block;
	margin-top: 8px;
	font: 700 32px/38px var(--qc-font-number);
}
.feedback {
	font: var(--qc-type-body);
}
h2 {
	font: var(--qc-type-section);
}
h2 span {
	font: var(--qc-type-table);
	color: var(--qc-warning);
	background: var(--qc-warning-bg);
	border-radius: var(--qc-radius-small);
	padding: 3px 8px;
	margin-left: 4px;
}
.links {
	margin-top: 16px;
}
.links a {
	color: var(--qc-ink);
	background: var(--qc-subtle);
	border-radius: var(--qc-radius-control);
	padding: 16px 12px;
	gap: 8px;
	font: var(--qc-type-table);
	font-weight: 600;
}
.links a:hover {
	background: var(--qc-selected);
	text-decoration: none;
}
.links .el-icon {
	color: var(--qc-action);
	font-size: 20px;
}
.links .arrow {
	font-size: 14px;
}
.links .arrow,
.heading a {
	margin-left: auto;
}
.heading {
	border-radius: var(--qc-radius-panel);
	background: linear-gradient(110deg, var(--qc-selected), var(--qc-brand-teal50));
	padding: 0 20px;
}
.heading img {
	align-self: flex-end;
	width: 68px;
	height: 88px;
	object-fit: contain;
	object-position: bottom;
}
.heading > div,
.heading > h2 {
	flex: 1;
	padding-block: 16px;
}
.heading p {
	margin-top: 4px;
}
.heading a {
	background: var(--qc-surface);
	border-radius: var(--qc-radius-control);
	padding: 9px 14px;
	font: var(--qc-type-table);
	font-weight: 600;
}
.handovers .heading {
	margin: 0 0 16px;
	border-radius: var(--qc-radius-control);
}
@media (max-width: 700px) {
	.heading {
		flex-wrap: wrap;
		padding: 16px;
	}
	.heading > div,
	.heading > h2 {
		flex-basis: 100%;
		padding: 0;
	}
	.heading img {
		display: none;
	}
}
.store-id {
	font: var(--qc-type-caption);
	color: var(--qc-muted);
}
</style>
