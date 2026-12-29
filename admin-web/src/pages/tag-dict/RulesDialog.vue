<template>
	<GcDialog
		v-model="visible"
		title="租户规则配置"
		width="590px"
		:show-footer="access.editRules"
		submit-text="保存规则"
		:loading="saving"
		:disabled="!!validation"
		@ok="save"
		@close="$emit('close')"
	>
		<el-form label-position="top" :disabled="saving || !access.editRules" @submit.prevent>
			<p>规则适用于当前企业的全部门店和两个工作流。</p>
			<section v-for="group in groups" :key="group.title">
				<h3>{{ group.title }}</h3>
				<div class="fields">
					<el-form-item v-for="field in group.fields" :key="field.key" :label="field.label">
						<el-input-number
							v-model="draft[field.key]"
							:min="1"
							:max="field.key === 'tag_limit' ? 20 : 2147483647"
							:precision="0"
							controls-position="right"
							@change="error = ''"
						/>
					</el-form-item>
				</div>
			</section>
			<p>每类上限包含系统「其他」，可设为 1 至 20。</p>
			<el-alert v-if="error || validation" type="error" :title="validation || error" :closable="false" />
		</el-form>
	</GcDialog>
</template>
<script setup lang="ts">
import { ref, computed } from 'vue'
import { ElMessage } from 'element-plus'
import GcDialog from '@/components/custom-dialog/index.vue'
import { useDictionary, enabled, messageFor, type Category, type Rules } from '@/api/tag-dict'
const { dictionary, access } = useDictionary()
const props = defineProps<{ rules: Rules; categories: Category[] }>()
const emit = defineEmits<{ saved: [value: Rules]; close: [] }>()
const visible = ref(true),
	saving = ref(false),
	error = ref('')
const draft = ref({ ...props.rules })
const groups = [
	{
		title: '单店报损预警',
		fields: [
			{ key: 'loss_days', label: '统计天数' },
			{ key: 'loss_count', label: '报损次数下限' },
		],
	},
	{
		title: 'SOP 高频问题',
		fields: [
			{ key: 'sop_days', label: '统计天数' },
			{ key: 'sop_stores', label: '涉及门店数下限' },
			{ key: 'sop_count', label: '累计次数下限' },
		],
	},
	{ title: '二级标签', fields: [{ key: 'tag_limit', label: '每类启用上限' }] },
] as const
const validation = computed(() => {
	if (
		Object.values(draft.value).some(v => !Number.isInteger(v) || v < 1 || v > 2147483647) ||
		draft.value.tag_limit > 20
	)
		return '请填写有效的正整数，标签上限不超过 20'
	const over = props.categories.filter(c => enabled(c) > draft.value.tag_limit)
	return over.length
		? '请先减少以下类目的启用标签：' + over.map(c => c.name + '（' + enabled(c) + '）').join('、')
		: ''
})
async function save() {
	if (!access.editRules || saving.value || validation.value) return
	saving.value = true
	try {
		const result = await dictionary.replaceRules({ ...draft.value })
		ElMessage.success('租户规则已更新')
		if ('receipt_only' in result) emit('close')
		else emit('saved', result)
	} catch (e) {
		error.value = messageFor(e)
	} finally {
		saving.value = false
	}
}
</script>
<style scoped>
.fields {
	display: flex;
	flex-wrap: wrap;
	gap: 16px;
}
section {
	border-top: 1px solid var(--qc-line);
	padding-top: 15px;
}
h3 {
	font-weight: 600;
	margin-bottom: 12px;
}
p {
	color: var(--qc-muted);
	margin-bottom: 14px;
	line-height: 1.6;
}
</style>
