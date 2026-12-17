<template>
	<div class="page">
		<div class="page-header" v-if="title">
			<hgroup class="page-heading">
				<h1>{{ title }}</h1>
				<slot name="subheading">
					<p>{{ subheading }}</p>
				</slot>
			</hgroup>
			<div class="page-header__center">
				<slot name="tabs"></slot>
			</div>
			<slot name="suffix"></slot>
		</div>
		<div class="page-toolbar fn-flex">
			<slot name="toolbar"></slot>
		</div>
		<slot name="pageContainer">
			<div class="page-container" :style="`flex-direction: ${column ? 'column' : 'row'}`">
				<div class="page-container__left" v-if="$slots.left" :style="{ width: `${leftWidth}px` }">
					<slot name="left"></slot>
				</div>
				<div class="page-container__right" :style="{ width: `calc(100% - ${$slots.left ? leftWidth : 0}px)` }">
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
	height: 100%;
	display: flex;
	flex-direction: column;
	padding: 12px 16px 16px;
	overflow: hidden;
}
.page-heading {
	display: flex;
}
.page-header {
	position: relative;
	display: flex;
	align-items: center;
	min-height: 52px;
	border-bottom: 1px solid #e1e2ec;

	hgroup {
		align-items: baseline;
		margin-right: auto;
		h1 {
			margin-right: 8px;
			color: #282c42;
			font-weight: 700;
			font-size: 24px;
			line-height: 32px;
		}

		p {
			color: #7b7e97;
			font-size: 14px;
			line-height: 21px;
		}
	}

	&__center {
		position: absolute;
		top: 50%;
		left: 50%;
		transform: translate(-50%, -50%);
	}
}

.page-toolbar:not(:empty) {
	min-height: 48px;
	align-items: flex-end;
}
.page-container {
	flex: 1;
	min-height: 0;
	height: calc(100% - 52px);
	display: flex;
	margin-top: 12px;
	&__left {
		margin-right: 4px;
	}
}
</style>
