<template>
	<GcDialog
		v-model="visible"
		title="默认责任人"
		width="580px"
		submit-text="保存"
		:loading="saving"
		:disabled="!valid"
		:show-footer="editable"
		@ok="save"
		@close="$emit('close')"
	>
		<strong>{{ store.name }} · {{ store.store_code }}</strong>
		<p>用于巡查整改和记事转待办。更改后，已有任务仍由原责任人处理。</p>
		<div v-loading="loading" class="people">
			<el-alert v-if="message" :title="message" type="error" :closable="false" />
			<section v-for="field in duties" :key="field">
				<template v-if="settings">
					<h4>{{ field === 'assignee' ? '默认执行人' : '默认复核人' }}</h4>
					<div v-if="settings[field]">{{ label(settings[field]) }}</div>
					<p :class="{ warn: !['OK', 'UNSET'].includes(settings[(field + '_reason') as ReasonKey]) }">
						{{ statuses[settings[(field + '_reason') as ReasonKey]] }}
					</p>
					<template v-if="editable && candidates">
						<el-select
							v-model="picked[field]"
							filterable
							clearable
							placeholder="不设置"
							no-data-text="暂无符合条件的候选人"
						>
							<el-option
								v-for="person in options(field)"
								:key="person.membership_id"
								:label="label(person)"
								:value="person.membership_id"
							/>
						</el-select>
						<el-button link type="primary" v-if="picked[field]" @click="picked[field] = null">
							清空
						</el-button>
						<p v-if="!choices(picked[field], options(field))" class="warn">请重新选择或清空此项</p>
					</template>
				</template>
			</section>
			<el-button v-if="message || unknown" :disabled="saving || loading" @click="load">重新读取</el-button>
		</div>
	</GcDialog>
</template>
<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { ElMessage } from 'element-plus'
import GcDialog from '@/components/custom-dialog/index.vue'
import userModule from '@/store/user.module'
import { organization, reason, type Store } from '@/api/organization'
import { choices, duties, label, selection, statuses, type Candidates, type Settings } from './default-people'
const props = defineProps<{ store: Pick<Store, 'id' | 'name' | 'store_code'> }>()
defineEmits<{ (event: 'close'): void }>()
const profile = userModule().profile!
const api = organization(profile)
const editable = profile.permissions.includes('store.default.update')
const visible = ref(true),
	loading = ref(false),
	saving = ref(false),
	message = ref('')
const settings = ref<Settings>(),
	candidates = ref<Candidates>()
type ReasonKey = 'assignee_reason' | 'reviewer_reason'
type Duty = (typeof duties)[number]
const picked = reactive<Record<Duty, string | null>>({ assignee: null, reviewer: null })
const unknown = computed(
	() => settings.value?.assignee_reason === 'UNKNOWN' || settings.value?.reviewer_reason === 'UNKNOWN',
)
function options(field: Duty) {
	return (field === 'assignee' ? candidates.value?.assignees : candidates.value?.reviewers) ?? []
}
const valid = computed(
	() =>
		editable &&
		!!settings.value &&
		!!candidates.value &&
		!unknown.value &&
		!loading.value &&
		!message.value &&
		duties.every(f => choices(picked[f], options(f))),
)
async function load() {
	loading.value = true
	message.value = ''
	settings.value = undefined
	candidates.value = undefined
	try {
		const path = 'stores/' + props.store.id
		settings.value = await api.get<Settings>(path + '/defaults')
		for (const field of duties) picked[field] = settings.value[field]?.membership_id ?? null
		if (editable && !unknown.value)
			candidates.value = await api.get<Candidates>(path + '/candidates', { purpose: 'DEFAULT' })
	} catch (e) {
		message.value = reason(e)
	} finally {
		loading.value = false
	}
}
onMounted(load)
async function save() {
	if (!valid.value || !settings.value || saving.value) return
	saving.value = true
	try {
		await api.saveDefaults(props.store.id, settings.value.revision, selection(picked.assignee, picked.reviewer))
		ElMessage.success('已保存默认责任人')
		visible.value = false
	} catch (e) {
		message.value = reason(e)
	} finally {
		saving.value = false
	}
}
</script>
<style scoped>
.people {
	min-height: 110px;
	overflow-wrap: anywhere;
}
section {
	padding: 14px 0;
	border-top: 1px solid var(--qc-line);
}
h4 {
	margin: 0 0 10px;
	color: var(--qc-ink);
}
p {
	margin: 10px 0;
	color: var(--qc-muted);
	line-height: 1.6;
}
.warn {
	color: var(--qc-warning);
}
.el-select {
	width: calc(100% - 55px);
	margin-right: 12px;
}
</style>
