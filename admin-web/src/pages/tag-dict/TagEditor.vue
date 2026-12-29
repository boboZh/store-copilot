<template>
	<GcDialog
		v-model="visible"
		:title="tag ? '编辑标签' : keyword ? '自由词转正' : '新增标签'"
		:submit-text="keyword ? '确认转正' : '保存'"
		:loading="saving"
		:disabled="!name.trim() || !!validation"
		@close="$emit('close')"
		@ok="save"
	>
		<el-form label-position="top" :disabled="saving" @submit.prevent>
			<p v-if="category" class="category">工作流 {{ category.workstream }} / {{ category.name }}</p>
			<p v-else class="category">类目编号 {{ keyword?.category_id }}</p>
			<el-form-item label="标签名称" required>
				<el-input
					v-model="name"
					:disabled="tag?.is_default_other"
					placeholder="请输入二级标签名称"
					@input="error = ''"
					@blur="touched = true"
				/>
			</el-form-item>
			<el-form-item label="AI 识别提示（选填）">
				<el-input v-model="hint" type="textarea" :rows="3" placeholder="描述标签适用的情形，帮助模型识别" />
			</el-form-item>
			<el-form-item label="排序值（越小越靠前）">
				<el-input-number v-model="order" :min="0" :max="2147483647" :precision="0" controls-position="right" />
			</el-form-item>
			<el-form-item v-if="canConfigureLoss" label="计入报损预警">
				<el-switch v-model="countsAsLoss" active-text="计入" inactive-text="不计入" />
			</el-form-item>
			<el-form-item v-if="!tag || access.status" label="状态">
				<el-radio-group v-model="status" :disabled="tag?.is_default_other" @change="error = ''">
					<el-radio value="ENABLED">启用</el-radio>
					<el-radio value="DISABLED">停用</el-radio>
				</el-radio-group>
			</el-form-item>
			<p v-if="tag?.is_default_other">系统「其他」用于未匹配的内容，不可改名或停用。</p>
			<p v-else-if="keyword">转正后将从本类待处理列表移除，历史记录保留原词。</p>
			<el-alert v-if="validation || error" :title="validation || error" type="error" :closable="false" />
		</el-form>
	</GcDialog>
</template>
<script setup lang="ts">
import { computed, ref } from 'vue'
import { ElMessage } from 'element-plus'
import GcDialog from '@/components/custom-dialog/index.vue'
import {
	useDictionary,
	enabled,
	messageFor,
	type Tag,
	type TagInput,
	type Category,
	type Keyword,
} from '@/api/tag-dict'

import { tagChanges } from '@/utils/tag-access'
const props = defineProps<{ category?: Category; tag?: Tag; keyword?: Keyword; limit?: number }>()
const { dictionary, access } = useDictionary()
const emit = defineEmits<{ close: []; saved: [] }>()
const visible = ref(true)
const saving = ref(false)
const touched = ref(false)
const error = ref('')
const name = ref(props.tag?.name ?? props.keyword?.keyword ?? '')
const hint = ref(props.tag?.prompt_hint ?? '')
const last = props.category?.items[props.category.items.length - 1]?.sort_order ?? 0
const order = ref(props.tag?.sort_order ?? Math.min(2147483647, last + 1))
const status = ref<TagInput['status']>(props.tag?.status ?? 'ENABLED')
const canConfigureLoss = computed(
	() =>
		props.category?.workstream === 'A' &&
		props.category.code === 'LOSS' &&
		!props.tag?.is_default_other &&
		!props.keyword,
)
const countsAsLoss = ref(props.tag?.counts_as_loss ?? false)
const validation = computed(() => {
	const value = name.value.trim()
	if (!value) return touched.value ? '请输入标签名称' : ''
	if (value === '其他' && !props.tag?.is_default_other) return '「其他」为系统保留名称'
	if (props.category?.items.some(item => item.id !== props.tag?.id && item.name === value))
		return '本类已有同名标签，请更换名称'
	if (!Number.isInteger(order.value) || order.value < 0) return '排序值须为非负整数'
	if (
		status.value === 'ENABLED' &&
		props.tag?.status !== 'ENABLED' &&
		props.limit &&
		props.category &&
		enabled(props.category) >= props.limit
	)
		return '本类已达到启用上限，可先停用其他标签或以停用状态保存'
	return ''
})
async function save() {
	if (props.tag ? !access.update : props.keyword ? !access.promote : !access.create) return
	if (saving.value || !name.value.trim() || validation.value) return
	saving.value = true
	const input: TagInput = {
		...(canConfigureLoss.value ? { counts_as_loss: countsAsLoss.value } : {}),
		name: name.value.trim(),
		prompt_hint: hint.value.trim() || null,
		sort_order: order.value,
		status: status.value,
	}
	try {
		if (props.tag) {
			const tag = props.tag
			const changes = tagChanges(tag, input, access)
			if (!Object.keys(changes).length) {
				visible.value = false
				return
			}
			await dictionary.update(tag.id, changes)
		} else if (props.keyword) await dictionary.promote(props.keyword.id, input)
		else if (props.category) await dictionary.create(props.category.id, input)
		else return
		ElMessage.success(props.keyword ? '自由词已转正' : '标签已保存')
		emit('saved')
	} catch (e) {
		error.value = messageFor(e)
	} finally {
		saving.value = false
	}
}
</script>
<style scoped>
.category {
	padding: 12px 14px;
	background: var(--qc-selected);
	border-radius: 6px;
	color: var(--qc-action);
	margin: 0 0 16px;
}
p {
	line-height: 1.6;
	color: var(--qc-muted);
}
</style>
