<template>
	<GcDialog v-model="visible" title="门店人员角色" width="630px" :show-footer="false" @close="$emit('close')">
		<strong>{{ store.name }} · {{ store.store_code }}</strong>
		<p>列出当前可见的直接授权及通过区域、企业继承的授权。</p>
		<el-alert v-if="error" type="error" :title="error" :closable="false" />
		<el-table v-else v-loading="loading" :data="data.grants" max-height="420" empty-text="暂无可见授权">
			<el-table-column prop="name" label="成员" />
			<el-table-column label="角色">
				<template #default="{ row }">{{ roleName(data.roles, row.role_id) }}</template>
			</el-table-column>
			<el-table-column label="来源">
				<template #default="{ row }">{{ direct(row as Grant) ? '门店直授' : '区域或企业' }}</template>
			</el-table-column>
		</el-table>
		<router-link to="/member">管理成员授权</router-link>
	</GcDialog>
</template>
<script setup lang="ts">
import { ref } from 'vue'
import GcDialog from '@/components/custom-dialog/index.vue'
import { management, type Grant } from '@/api/roles'
import { useList, type Store } from '@/api/organization'
import userModule from '@/store/user.module'
import { roleName } from '../role/access'
const props = defineProps<{ store: Store }>()
defineEmits<{ (event: 'close'): void }>()
const visible = ref(true)
const profile = userModule().profile!
const api = management(profile)
const { data, loading, error } = useList(
	async () => ({
		grants: await api.associated({ store_id: props.store.id }),
		roles: profile.permissions.includes('role.read') ? await api.roles() : [],
	}),
	{ grants: [], roles: [] },
)
function direct(grant: Grant) {
	return grant.use_scopes.some(s => s.kind === 'STORE' && s.store_id === props.store.id)
}
</script>
<style scoped>
p {
	margin: 14px 0;
	color: var(--qc-muted);
}
a {
	display: inline-block;
	margin-top: 18px;
	color: var(--qc-action);
}
</style>
