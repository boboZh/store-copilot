<template>
	<div>
		<el-dialog
			v-bind="loading ? { ...$attrs, showClose: false, closeOnPressEscape: false } : $attrs"
			v-model="visible"
			class="custom-dialog"
			:title="title"
			:width="width"
			:close-on-click-modal="false"
			destroy-on-close
			@open="emit('open')"
			@close="emit('close')"
		>
			<template v-if="$slots.header" #header><slot name="header" /></template>
			<slot />
			<template v-if="showFooter" #footer>
				<slot name="footer">
					<div class="dialog-footer">
						<div class="footer-left"><slot name="footerLeft" /></div>
						<el-button :disabled="loading" @click="cancel">取消</el-button>
						<el-button type="primary" :loading="loading" :disabled="disabled" @click="emit('ok')">
							{{ submitText }}
						</el-button>
					</div>
				</slot>
			</template>
		</el-dialog>
	</div>
</template>

<script lang="ts">
export default { name: 'CustomDialog', inheritAttrs: false }
</script>

<script setup lang="ts">
import { computed } from 'vue'

const props = withDefaults(
	defineProps<{
		modelValue: boolean
		title?: string
		width?: string | number
		loading?: boolean
		disabled?: boolean
		showFooter?: boolean
		submitText?: string
	}>(),
	{ title: '', width: '480px', loading: false, disabled: false, showFooter: true, submitText: '确定' },
)

const emit = defineEmits<{
	(event: 'update:modelValue', value: boolean): void
	(event: 'open' | 'close' | 'cancel' | 'ok'): void
}>()
const visible = computed({
	get: () => props.modelValue,
	set: value => emit('update:modelValue', value),
})
function cancel() {
	if (props.loading) return
	visible.value = false
	emit('cancel')
}
</script>

<style scoped>
.dialog-footer {
	display: flex;
	align-items: center;
	flex-wrap: wrap;
	gap: 12px;
}
.footer-left {
	flex: 1;
	text-align: left;
}
.el-button + .el-button {
	margin: 0;
}
</style>
