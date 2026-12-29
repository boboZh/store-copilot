<template>
	<div class="page">
		<div class="page-header" v-if="title">
			<hgroup class="page-heading">
				<h1>{{ title }}</h1>
				<slot name="subheading">
					<p v-if="subheading">{{ subheading }}</p>
				</slot>
			</hgroup>
			<div v-if="$slots.tabs" class="page-header__center">
				<slot name="tabs"></slot>
			</div>
			<div v-if="$slots.suffix" class="page-actions"><slot name="suffix"></slot></div>
		</div>
		<div v-if="$slots.toolbar" class="page-toolbar">
			<slot name="toolbar"></slot>
		</div>
		<slot name="pageContainer">
			<div class="page-container" :style="`flex-direction: ${column ? 'column' : 'row'}`">
				<div class="page-container__left" v-if="$slots.left" :style="{ flexBasis: `${leftWidth}px` }">
					<slot name="left"></slot>
				</div>
				<div class="page-container__right">
					<slot></slot>
				</div>
			</div>
		</slot>
	</div>
</template>
<script lang="ts">
export default { name: 'CustomPage' }
</script>

<script setup lang="ts">
withDefaults(
	defineProps<{
		title?: string
		subheading?: string
		leftWidth?: number
		column?: boolean
	}>(),
	{ title: '', subheading: '', leftWidth: 224, column: false },
)
</script>
<style lang="scss" scoped>
.page {
	min-height: 100%;
	display: flex;
	flex-direction: column;
	gap: 16px;
	overflow-wrap: anywhere;
}
.page-header,
.page-actions,
.page-heading {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 12px;
}
.page-heading {
	align-items: baseline;
	margin-right: auto;
	gap: 4px 16px;
	h1 {
		font: var(--qc-type-title);
	}
	p {
		font: var(--qc-type-table);
		color: var(--qc-muted);
	}
}
.page-actions :deep(.el-button + .el-button) {
	margin: 0;
}
.page-container {
	display: flex;
	gap: 16px;
	flex: 1;
	&__left,
	&__right {
		min-width: 0;
	}
	&__right {
		flex: 1;
	}
}
@media (max-width: 860px) {
	.page-container {
		flex-wrap: wrap;
		&__left,
		&__right {
			min-width: 100%;
		}
	}
}
</style>
