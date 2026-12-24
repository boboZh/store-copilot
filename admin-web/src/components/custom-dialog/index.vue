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

<style lang="scss">
.custom-dialog {
	--el-dialog-margin-top: 120px;
	.el-dialog__header {
		padding: 0 16px 0 24px;
		height: 56px;
		line-height: 56px;
		.el-dialog__title {
			font-size: 20px;
			color: #282c42;
			font-weight: 600;
		}
		.el-dialog__headerbtn {
			top: 0;
			.el-dialog__close {
				color: #acc2fd;
			}
		}
	}
	.el-dialog__body {
		margin-right: 3px;
		padding: 0px 32px;
		overflow: auto;
		max-height: calc(100vh - 300px);
	}
	.el-dialog__footer {
		height: 70px;
		padding: 20px 12px 20px 0px;
		.dialog-footer {
			display: flex;
			align-items: center;
			.footer-left {
				flex: 1;
				text-align: left;
			}
		}

		.el-button {
			height: 30px;
			padding: 7px 12px;
		}
		.el-button + .el-button {
			margin-left: 8px;
		}
	}
}
</style>
