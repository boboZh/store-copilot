<template>
	<GcPage title="角色权限管理" class="access-page" v-loading="loading || opening">
		<template #suffix>
			<el-button @click="reload">刷新</el-button>
			<el-button type="primary" v-if="has('role.create') && !error" @click="open()">新建角色</el-button>
		</template>
		<template #pageContainer>
			<main>
				<el-alert v-if="error || failure" :title="error || failure" type="error" :closable="false" />
				<el-table :data="data.roles" empty-text="暂无可见角色">
					<el-table-column label="角色名称" min-width="170">
						<template #default="{ row }">{{ roleName(data.roles, row.id) }}</template>
					</el-table-column>
					<el-table-column label="类型" width="150">
						<template #default="{ row }">
							{{
								row.kind === 'ADMIN'
									? '产品管理员 · IAM'
									: row.kind === 'PRESET'
										? '预置模板'
										: '自定义'
							}}
						</template>
					</el-table-column>
					<el-table-column label="状态" width="100">
						<template #default="{ row }">
							<el-tag :type="row.status === 'ACTIVE' ? 'success' : 'info'">
								{{ row.status === 'ACTIVE' ? '启用' : '停用' }}
							</el-tag>
						</template>
					</el-table-column>
					<el-table-column label="操作" min-width="330">
						<template #default="{ row, $index }">
							<el-button link type="primary" @click="open(data.roles[$index])">权限详情</el-button>
							<el-button
								link
								v-if="can(data.roles[$index], 'role.copy')"
								type="primary"
								@click="open(data.roles[$index], true)"
							>
								复制
							</el-button>
							<el-popconfirm
								v-if="can(data.roles[$index], 'role.disable')"
								:title="`确认${row.status === 'ACTIVE' ? '停用' : '启用'}「${roleName(data.roles, row.id)}」？`"
								width="300"
								@confirm="toggle(data.roles[$index])"
							>
								<template #reference>
									<el-button link type="primary">
										{{ data.roles[$index].status === 'ACTIVE' ? '停用' : '启用' }}
									</el-button>
								</template>
							</el-popconfirm>
							<el-popconfirm
								v-if="can(data.roles[$index], 'role.delete')"
								:title="`确认删除「${roleName(data.roles, row.id)}」？`"
								width="300"
								@confirm="commit(() => api.remove(data.roles[$index]))"
							>
								<template #reference><el-button link type="danger">删除</el-button></template>
							</el-popconfirm>
						</template>
					</el-table-column>
				</el-table>
			</main>
			<el-drawer
				v-model="visible"
				:title="drawerTitle"
				size="min(760px,95%)"
				destroy-on-close
				:before-close="close"
			>
				<el-alert v-if="failure" :title="failure" type="error" :closable="false" />
				<el-alert
					v-if="copy"
					title="仅复制操作权限。成员、范围和委派需另行配置。"
					type="info"
					:closable="false"
				/>
				<el-form label-position="top">
					<el-form-item label="角色名称" v-if="!detail || copy || can(detail, 'role.update')">
						<el-input v-model="name" placeholder="请输入角色名称" />
						<el-button
							v-if="detail && !copy"
							link
							type="primary"
							:disabled="!name.trim() || name.trim() === detail.name || busy"
							@click="rename"
						>
							保存名称
						</el-button>
					</el-form-item>
					<el-tabs v-model="tab">
						<el-tab-pane label="操作权限" name="permissions">
							<PermissionGroups
								v-model="permissions"
								:items="data.catalog.items"
								:editable="editable ? data.catalog.grantable_permissions : []"
							/>
						</el-tab-pane>
						<el-tab-pane
							v-if="detail && !copy && detail.delegation && can(detail, 'delegation.update')"
							label="委派范围"
							name="delegation"
						>
							<el-form-item v-for="field in fields" :key="field.key" :label="field.label">
								<el-select
									multiple
									filterable
									v-model="detail.delegation[field.key]"
									placeholder="未委派"
								>
									<el-option
										v-for="r in targets(field.key)"
										:key="r.id"
										:value="r.id"
										:label="roleName(data.roles, r.id)"
									/>
								</el-select>
							</el-form-item>
							<strong>可授予的操作权限</strong>
							<PermissionGroups
								v-model="detail.delegation.grantable_permissions"
								:items="data.catalog.items"
								:editable="data.catalog.grantable_permissions"
							/>
						</el-tab-pane>
						<el-tab-pane v-if="peopleRole" label="关联成员" name="people">
							<div v-if="peopleFailed">
								<el-alert title="关联成员加载失败" type="error" :closable="false" />
								<el-button @click="loadPeople(peopleRole)">重试</el-button>
							</div>
							<el-table v-else v-loading="peopleLoading" :data="people" empty-text="暂无可见授权">
								<el-table-column prop="name" label="成员" />
								<el-table-column prop="membership_id" label="成员编号" min-width="310" />
								<el-table-column label="可见使用范围">
									<template #default="{ row }">{{ row.use_scopes.length }} 项</template>
								</el-table-column>
							</el-table>
							<router-link to="/member">管理成员授权</router-link>
						</el-tab-pane>
					</el-tabs>
				</el-form>
				<template #footer>
					<el-button :disabled="busy" @click="visible = false">关闭</el-button>
					<el-button
						v-if="tab === 'delegation' || (tab === 'permissions' && (editable || copy))"
						type="primary"
						:loading="busy"
						:disabled="!name.trim()"
						@click="save"
					>
						{{ tab === 'delegation' ? '保存委派' : copy ? '确认复制' : detail ? '保存权限' : '确认新建' }}
					</el-button>
				</template>
			</el-drawer>
		</template>
	</GcPage>
</template>
<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import GcPage from '@/components/custom-page/index.vue'
import userModule from '@/store/user.module'
import { identity } from '@/utils/identity'
import { useList, reason } from '@/api/organization'
import { management, type Detail, type Role } from '@/api/roles'
import { permitted, roleName, useCommit, useRolePeople } from './access'
import PermissionGroups from './PermissionGroups.vue'

const profile = userModule().profile!
const has = (op: string) => profile.permissions.includes(op)
const can = (row: Role, op: string) => permitted(profile.permissions, row, op)
const api = management(profile)
const { data, loading, error, reload } = useList(
	async () => ({ roles: await api.roles(), catalog: await api.catalog() }),
	{ roles: [], catalog: { items: [], grantable_permissions: [] } },
)
const detail = ref<Detail>()
const visible = ref(false),
	opening = ref(false),
	copy = ref(false)
const drawerTitle = computed(() => {
	const current = detail.value
	if (!current) return '新建角色'
	const label = roleName([current, ...data.value.roles], current.id)
	return copy.value ? `复制角色「${label}」` : label
})
const tab = ref('permissions'),
	name = ref(''),
	permissions = ref<string[]>([])
const peopleRole = computed(() =>
	detail.value && detail.value.kind !== 'ADMIN' && !copy.value && has('grant.read') ? detail.value.id : undefined,
)
const {
	people,
	loading: peopleLoading,
	failed: peopleFailed,
	load: loadPeople,
} = useRolePeople(role_id => api.associated({ role_id }))
watch(() => (visible.value && tab.value === 'people' ? peopleRole.value : undefined), loadPeople)
const {
	busy,
	error: failure,
	commit,
} = useCommit(
	() => identity.reload('roles'),
	async () => {
		visible.value = false
		await reload()
	},
)
const editable = computed(
	() => !copy.value && (detail.value ? can(detail.value, 'role.permissions.update') : has('role.create')),
)
const fields = [
	{ key: 'assignable_role_ids', label: '可分配角色' },
	{ key: 'manageable_role_ids', label: '可管理角色' },
] as const
function targets(key: string) {
	return data.value.roles.filter(
		r => r.id !== detail.value?.id && r.kind !== 'ADMIN' && (key === 'assignable_role_ids' || r.kind === 'CUSTOM'),
	)
}
function close(done: () => void) {
	if (!busy.value) done()
}
async function open(row?: Role, duplicate = false) {
	if (opening.value || busy.value) return
	opening.value = true
	failure.value = ''
	try {
		const current = row ? await api.detail(row) : undefined
		if (duplicate && (!current || !can(current, 'role.copy'))) {
			await reload()
			return
		}
		detail.value = current
		name.value = (current?.name ?? '') + (duplicate ? ' 副本' : '')
		permissions.value = current?.permissions.slice() ?? []
		tab.value = 'permissions'
		copy.value = duplicate
		visible.value = true
	} catch (e) {
		failure.value = reason(e)
	} finally {
		opening.value = false
	}
}
function toggle(row: Role) {
	return commit(() => api.patch(row, { status: row.status === 'ACTIVE' ? 'DISABLED' : 'ACTIVE' }))
}
function rename() {
	const row = detail.value!
	return commit(() => api.patch(row, { name: name.value.trim() }))
}
function save() {
	const role = detail.value
	if (!role || copy.value) return commit(() => api.create(name.value.trim(), permissions.value, role))
	if (tab.value === 'delegation' && role.delegation) return commit(() => api.delegate(role, role.delegation!))
	if (editable.value) return commit(() => api.permissions(role, permissions.value))
}
</script>
<style scoped src="./page.css"></style>
