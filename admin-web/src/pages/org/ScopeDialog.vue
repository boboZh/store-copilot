<template>
	<GcDialog
		v-model="visible"
		title="督导管辖"
		width="620px"
		:loading="busy"
		:disabled="!chosen || !changes.length || loading"
		submit-text="保存管辖"
		@close="$emit('close')"
		@ok="save"
	>
		<div v-loading="loading">
			<el-alert v-if="message || error" :title="message || error" type="error" :closable="false" />
			<el-form label-position="top" :disabled="busy">
				<el-form-item label="督导">
					<el-select v-model="chosen" filterable placeholder="选择已绑定的督导" @change="reset">
						<el-option
							v-for="[id, label] in people"
							:key="id"
							:label="label + ' · ' + id.slice(-6)"
							:value="id"
						/>
					</el-select>
				</el-form-item>
				<el-empty v-if="!loading && !people.size" description="请先在人员与角色中绑定督导" :image-size="66" />
				<template v-if="chosen">
					<el-form-item label="按区域管辖（含全部下级区域及后续新增门店）">
						<el-select v-model="regionsChosen" multiple filterable placeholder="选择区域">
							<el-option
								v-for="r in regions"
								:key="r.id"
								:label="regionNames.get(r.id)"
								:value="r.id"
								:disabled="!canGrant(r.status === 'ACTIVE', 'REGION', r.id)"
							/>
						</el-select>
					</el-form-item>
					<el-form-item label="按门店单独授权">
						<el-select v-model="storesChosen" multiple filterable placeholder="选择门店">
							<el-option
								v-for="s in stores"
								:key="s.id"
								:label="s.name + ' · ' + s.store_code"
								:value="s.id"
								:disabled="!canGrant(liveStore(s.id), 'STORE', s.id)"
							/>
						</el-select>
					</el-form-item>
					<p>
						新增 {{ changes.filter(c => !c.id).length }} 项，解除
						{{ changes.filter(c => c.id).length }} 项。逐项生效，换区后请核对未交接工作。
					</p>
				</template>
			</el-form>
		</div>
	</GcDialog>
</template>
<script setup lang="ts">
import { computed, ref } from 'vue'
import { ElMessage } from 'element-plus'
import GcDialog from '@/components/custom-dialog/index.vue'
import { api, useList, reason, type Binding, type Scope, type Region, type Store } from '@/api/organization'
import userModule from '@/store/user.module'
import { scopeChanges } from './scope-changes'
const user = userModule()
const visible = ref(true)
const props = defineProps<{ regions: Region[]; stores: Store[]; regionNames: Map<string, string> }>()
const emit = defineEmits<{ close: [] }>()
const { data, loading, error, reload } = useList(
	async () => {
		const [bindings, scopes] = await Promise.all([api.bindings(), api.scopes()])
		return { bindings, scopes }
	},
	{ bindings: [] as Binding[], scopes: [] as Scope[] },
)
function liveStore(id: string) {
	const store = props.stores.find(s => s.id === id)
	return store?.status === 'ACTIVE' && props.regions.some(r => r.id === store.region_id && r.status === 'ACTIVE')
}
const active = computed(
	() =>
		new Map(
			data.value.bindings
				.filter(b => b.role_code === 'SUPERVISOR' && b.status === 'ACTIVE' && liveStore(b.store_id))
				.map(b => [b.user_id, b.user_name_snapshot]),
		),
)
const people = computed(() => {
	const result = new Map(active.value)
	for (const scope of data.value.scopes)
		if (!result.has(scope.user_id)) {
			const old = data.value.bindings.find(b => b.user_id === scope.user_id)
			result.set(scope.user_id, (old?.user_name_snapshot || '原督导') + '（仅可解除）')
		}
	return result
})
const chosen = ref(''),
	busy = ref(false),
	message = ref('')
const regionsChosen = ref<string[]>([]),
	storesChosen = ref<string[]>([])
const existing = computed(() => data.value.scopes.filter(s => s.user_id === chosen.value))
function reset() {
	message.value = ''
	regionsChosen.value = existing.value.filter(s => s.scope_type === 'REGION').map(s => s.scope_id)
	storesChosen.value = existing.value.filter(s => s.scope_type === 'STORE').map(s => s.scope_id)
}
function canGrant(enabled: boolean, type: Scope['scope_type'], id: string) {
	return (
		(enabled && active.value.has(chosen.value)) ||
		existing.value.some(s => s.scope_type === type && s.scope_id === id)
	)
}
const changes = computed(() => {
	const desired: Scope[] = []
	for (const type of ['REGION', 'STORE'] as const) {
		for (const id of type === 'REGION' ? regionsChosen.value : storesChosen.value)
			desired.push({ id: '', user_id: chosen.value, scope_type: type, scope_id: id })
	}
	return scopeChanges(existing.value, desired, chosen.value === user.userId)
})
async function save() {
	if (busy.value) return
	busy.value = true
	let count = 0
	try {
		for (const { id, ...grant } of changes.value) {
			if (id) await api.remove('supervisor-scopes', id)
			else await api.grantScope(grant)
			count++
		}
		ElMessage.success('管辖已更新')
		emit('close')
	} catch (e) {
		await reload()
		reset()
		message.value = '已完成 ' + count + ' 项，请核对当前范围。' + reason(e)
	} finally {
		busy.value = false
	}
}
</script>
