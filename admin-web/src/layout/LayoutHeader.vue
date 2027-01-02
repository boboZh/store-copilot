<template>
	<div class="layout-header">
		<div class="left">
			<button
				v-if="showMenu"
				class="icon-box"
				:aria-expanded="!user.isCollapse"
				type="button"
				aria-label="切换菜单折叠"
				@click="user.changeCollapse"
			>
				<el-icon v-if="!user.isCollapse"><Fold /></el-icon>
				<el-icon v-else><Expand /></el-icon>
			</button>
			<el-icon aria-hidden="true"><OfficeBuilding /></el-icon>
			<span class="username" :title="[currentName, user.tenantId].filter(Boolean).join(' · ')">
				{{ currentName || user.tenantId }}
			</span>
		</div>
		<div class="right">
			<ContextPicker v-if="user.profile?.platform" />
			<el-select
				v-else-if="user.profile?.roles.length"
				aria-label="当前角色"
				placeholder="选择角色"
				class="roles"
				:model-value="user.profile.current_role_id ?? undefined"
				:disabled="busy || user.selecting"
				@change="user.selectRole"
			>
				<el-option v-for="role in user.profile.roles" :key="role.id" :label="role.name" :value="role.id" />
			</el-select>

			<el-button :disabled="busy || user.selecting" @click="openTenants()">查看企业</el-button>
			<el-dialog v-model="visible" title="可用企业" width="min(440px,92vw)" append-to-body>
				<p v-if="!tenants.length">暂无可用企业，请联系管理员。</p>
				<div v-for="tenant in tenants" :key="tenant.tenant_id" class="tenant">
					{{ tenant.tenant_name }}
					<span v-if="tenant.tenant_id === user.tenantId">当前企业</span>
					<el-button
						v-else-if="tenants.length > 1"
						:disabled="busy || user.selecting"
						@click="switchTenant(tenant)"
					>
						切换
					</el-button>
				</div>
			</el-dialog>
			<el-button text :disabled="busy || user.selecting" @click="logout">退出登录</el-button>
		</div>
	</div>
</template>

<script setup lang="ts">
import { ref, onMounted, computed } from 'vue'
import ContextPicker from './ContextPicker.vue'
import { bff, isolated } from '@/utils/platform'
import request from '@/utils/request'
import { type Tenant, parseTenants } from '@/utils/iam'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Fold, Expand, OfficeBuilding } from '@element-plus/icons-vue'
import { IdentityBusyError } from '@/utils/session-sync'
import userModule from '@/store/user.module'
const user = userModule()
defineProps<{ showMenu?: boolean }>()
const busy = ref(false)
const visible = ref(false)
const tenants = ref<Tenant[]>([])
const currentName = computed(() => tenants.value.find(t => t.tenant_id === user.tenantId)?.tenant_name)
async function openTenants(open = true) {
	if (busy.value) return
	busy.value = true
	try {
		const response = await request.get(bff + '/tenants')
		tenants.value = parseTenants(isolated ? response.data : response.data.data, user.userId, user.tenantId)
		visible.value = open
	} catch (error) {
		if (error instanceof Error && error.message.includes('账号或企业')) ElMessage.warning(error.message)
	} finally {
		busy.value = false
	}
}
onMounted(() => openTenants(false))
async function switchTenant(tenant: Tenant) {
	const confirmed = await ElMessageBox.confirm(
		'切换到「' + tenant.tenant_name + '」后未保存的内容会丢失，是否继续？',
		'切换企业',
	).then(
		() => true,
		() => false,
	)
	if (!confirmed) return
	busy.value = true
	try {
		await user.switchTenant(tenant.tenant_id)
	} catch (error) {
		if (error instanceof IdentityBusyError) ElMessage.warning(error.message)
	} finally {
		busy.value = false
	}
}
async function logout() {
	busy.value = true
	try {
		await user.logout()
	} catch (error) {
		if (error instanceof IdentityBusyError) return ElMessage.warning(error.message)
		ElMessage.error('未确认退出，请检查网络后再次点击退出登录，或刷新页面确认登录状态。')
	} finally {
		busy.value = false
	}
}
</script>

<style scoped>
.tenant,
.layout-header,
.left,
.right {
	display: flex;
	align-items: center;
	gap: 12px;
}
.tenant {
	padding: 12px 0;
	justify-content: space-between;
	overflow-wrap: anywhere;
}
.tenant span {
	flex-shrink: 0;
	color: var(--qc-action);
}
.tenant + .tenant {
	border-top: 1px solid var(--qc-line);
}
.layout-header {
	flex-wrap: wrap;
	justify-content: space-between;
	padding: 16px clamp(16px, 2.3vw, 32px) 8px;
	color: var(--qc-muted);
	font: var(--qc-type-table);
}
.left {
	flex: 1 1 180px;
	min-width: 0;
	gap: 8px;
	font-weight: 600;
}
.icon-box {
	display: grid;
	place-items: center;
	cursor: pointer;
	width: 40px;
	height: 40px;
	flex-shrink: 0;
	color: var(--qc-ink);
	font-size: 20px;
	background: transparent;
	border: 0;
	border-radius: var(--qc-radius-control);
}
.icon-box:hover {
	background: var(--qc-selected);
}
.username {
	overflow: hidden;
	white-space: nowrap;
	text-overflow: ellipsis;
}
.right {
	flex-wrap: wrap;
	gap: 8px;
}
.roles {
	width: 164px;
}
.right .el-button + .el-button {
	margin: 0;
}
@media (max-width: 500px) {
	.right {
		width: 100%;
	}
	.roles {
		flex: 1;
		min-width: 96px;
	}
	.right .el-button {
		padding-inline: 8px;
	}
}
</style>
