<template>
	<GcPage class="dashboard" title="工作台" :subheading="user.profile?.display_name" v-loading="loading">
		<template #suffix><el-button :icon="Refresh" @click="reload">刷新</el-button></template>
		<template #pageContainer>
			<main>
				<section v-if="cards.length" class="metrics">
					<article v-for="card in cards" :key="card.label">
						<el-icon :class="card.tone"><component :is="card.icon" /></el-icon>
						<div>
							<span>{{ card.label }}</span>
							<strong>{{ card.value ?? '加载失败' }}</strong>
						</div>
					</article>
				</section>
				<section v-if="links.length">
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
					<section>
						<div class="heading">
							<h2>
								无绑定待交接
								<span>{{ alerts.length }}</span>
							</h2>
							<router-link to="/member/handover?filter=unbound">查看全部</router-link>
						</div>
						<p>以下人员在对应门店没有有效角色，但仍有未结事项。请核对离职、调店或换区情况。</p>
						<el-alert v-if="failed" title="交接提醒加载失败，请刷新重试" type="error" :closable="false" />
						<el-table v-else :data="alerts.slice(0, 6)" empty-text="暂无需要核对的交接">
							<el-table-column label="成员" prop="name" />
							<el-table-column label="门店" min-width="190">
								<template #default="{ row }">
									{{ row.storeName }}
									<div class="store-id">门店 ID {{ row.storeId }}</div>
								</template>
							</el-table-column>
							<el-table-column label="执行任务" prop="assigneeCount" />
							<el-table-column label="复核任务" prop="reviewerCount" />
							<el-table-column label="待确认巡查" prop="pendingInspectionCount" />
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
				<el-empty v-if="!cards.length && !links.length" :description="emptyMessage" />
			</main>
		</template>
	</GcPage>
</template>
<script setup lang="ts">
import { computed, ref, onMounted } from 'vue'
import { ArrowRight, Shop, User, PriceTag, Refresh, Switch, OfficeBuilding } from '@element-plus/icons-vue'
import GcPage from '@/components/custom-page/index.vue'
import GcAuth from '@/components/custom-auth/index.vue'
import userModule from '@/store/user.module'
import { managementEntries, available } from '@/utils/entries'
import { loadDashboard, type WorkRow } from './dashboard'
import request from '@/utils/request'
import { contextHeaders } from '@/utils/tenant'
const user = userModule()
const emptyMessage = computed(() => {
	const p = user.profile
	if (p?.access === 'NONE') return '暂无产品访问资格，请联系企业管理员'
	if (p?.access === 'BASIC') return '已进入工作台，请联系管理员分配角色'
	if (!p?.current_role_id) return '请从右上角选择一个角色进入工作台'
	return '当前角色暂无可查看的管理内容'
})
const allowed = (permission: string) => user.permissions.includes(permission)
const stores = ref<number>(),
	members = ref<number>(),
	tags = ref<number>(),
	alerts = ref<WorkRow[]>([])
const loading = ref(false),
	failed = ref(false)
const cards = computed(() =>
	[
		{ label: '门店总数', icon: Shop, value: stores.value, tone: 'blue', permission: 'store.read' },
		{ label: '已授权人数', icon: User, value: members.value, tone: 'green', permission: 'grant.read' },
		{ label: '启用标签数', icon: PriceTag, value: tags.value, tone: 'purple', permission: 'tag.read' },
	].filter(item => allowed(item.permission)),
)
const links = computed(() =>
	managementEntries
		.filter(entry => available(entry, user.permissions, user.profile?.tenant_scope))
		.map(entry => ({
			...entry,
			icon:
				entry.path === '/member/handover'
					? Switch
					: entry.path === '/org'
						? OfficeBuilding
						: entry.path === '/tag-dict'
							? PriceTag
							: User,
		})),
)
async function reload() {
	const p = user.profile
	if (loading.value || !p?.current_role_id) return
	loading.value = true
	failed.value = false
	stores.value = members.value = tags.value = undefined
	alerts.value = []
	const headers = contextHeaders(p)
	const data = await loadDashboard(
		p.permissions,
		async (path, params) => (await request.get('/v1/' + path, { params, headers })).data.data,
	)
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
.dashboard {
	background: white;
	border-radius: 10px;
	min-width: 810px;
}
.store-id {
	overflow-wrap: anywhere;
	font-size: 12px;
	line-height: 1.6;
	color: #737b94;
}
main {
	overflow: auto;
	padding: 22px 4px;
}
section + section {
	margin-top: 32px;
}
.metrics,
.links {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
	gap: 18px;
}
article,
.links a,
.heading {
	display: flex;
	align-items: center;
	gap: 16px;
}
article {
	padding: 24px;
	border-radius: 12px;
	border: 1px solid #e4eaf5;
}
article .el-icon {
	font-size: 25px;
	width: 52px;
	height: 52px;
	border-radius: 14px;
}
.blue {
	color: #4269df;
	background: #edf3ff;
}
.green {
	color: #008672;
	background: #def7ef;
}
.purple {
	color: #7145cc;
	background: #f2ecff;
}
article span,
p {
	color: #727d97;
}
article strong {
	display: block;
	margin-top: 8px;
	color: #232f49;
	font-size: 28px;
}
h2 {
	font-size: 17px;
	font-weight: 650;
}
h2 span {
	font-size: 14px;
	color: #b85814;
	background: #fff3e6;
	border-radius: 6px;
	padding: 3px 8px;
	margin-left: 5px;
}
.links {
	margin-top: 14px;
}
.links a {
	color: #314064;
	background: #f5f8ff;
	border-radius: 8px;
	padding: 18px;
	font-weight: 600;
}
.links a:hover {
	background: #eaf0ff;
}
.links .el-icon {
	color: #5076e0;
	font-size: 19px;
}
.links .arrow,
.heading a {
	margin-left: auto;
}
p {
	margin: 12px 0 16px;
	line-height: 1.6;
}
</style>
