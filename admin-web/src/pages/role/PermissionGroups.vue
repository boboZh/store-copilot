<template>
	<div v-if="items.length" class="permission-tree">
		<div class="toolbar">
			<span>
				已选
				<strong>{{ count(items) }}</strong>
				/ {{ items.length }} 项
			</span>
			<el-button link type="primary" @click="expandAll(true)">全部展开</el-button>
			<el-button link type="primary" @click="expandAll(false)">全部收起</el-button>
		</div>
		<el-checkbox-group v-model="selected">
			<details
				v-for="group in groups"
				:key="group.title"
				ref="branches"
				class="client"
				:open="group === initialGroup"
			>
				<summary>
					<el-icon class="arrow" aria-hidden="true"><ArrowRightBold /></el-icon>
					{{ group.title }}
					<span class="count" :class="{ active: count(group.rows) }">
						{{ count(group.rows) }} / {{ group.rows.length }}
					</span>
				</summary>
				<details
					v-for="[name, rows] in group.modules"
					:key="name"
					ref="branches"
					class="module"
					:open="rows === initialModule"
				>
					<summary>
						<el-icon class="arrow" aria-hidden="true"><ArrowRightBold /></el-icon>
						{{ name }}
						<span class="count" :class="{ active: count(rows) }">
							{{ count(rows) }} / {{ rows.length }}
						</span>
					</summary>
					<div v-for="p in rows" :key="p.code" class="operation">
						<el-checkbox :value="p.code" :disabled="!p.configurable || !editable.includes(p.code)">
							{{ p.name }}
						</el-checkbox>
						<el-alert
							v-if="p.code === 'action.transfer' && selected.includes(p.code)"
							:closable="false"
							type="info"
							title="转派任务还需在同一角色勾选「查看本人待办、详情和日志」。转派提报的 SOP 建议还需建议池读取权限。"
						/>
					</div>
				</details>
			</details>
		</el-checkbox-group>
	</div>
	<el-empty v-else description="暂无操作权限" />
</template>
<script setup lang="ts">
import { computed, useTemplateRef } from 'vue'
import { ArrowRightBold } from '@element-plus/icons-vue'
import type { Permission } from '@/api/roles'
import { permissionTree } from './permission-tree'

const selected = defineModel<string[]>({ required: true })
const props = defineProps<{ items: Permission[]; editable: string[] }>()
const groups = computed(() => permissionTree(props.items))
const checked = computed(() => new Set(selected.value))
function count(rows: Permission[]) {
	return rows.filter(row => checked.value.has(row.code)).length
}

// 仅在抽屉打开时定位首个已选模块，后续勾选不改变展开状态。
const initialGroup = groups.value.find(group => count(group.rows)) ?? groups.value[0]
const modules = initialGroup ? Array.from(initialGroup.modules.values()) : []
const initialModule = modules.find(rows => count(rows)) ?? modules[0]
const branches = useTemplateRef<HTMLDetailsElement[]>('branches')
function expandAll(open: boolean) {
	for (const branch of branches.value ?? []) branch.open = open
}
</script>
<style scoped>
.permission-tree {
	--indent: 28px;
	--row-height: var(--qc-height-compact);
	font: var(--qc-type-table);
}
.toolbar,
summary {
	display: flex;
	align-items: center;
	gap: 8px;
}
.toolbar {
	flex-wrap: wrap;
	color: var(--qc-muted);
	margin-bottom: 8px;
}
.toolbar span {
	margin-right: auto;
}
.toolbar strong,
.count.active {
	color: var(--qc-action);
}
.toolbar .el-button {
	margin: 0;
}
.client + .client {
	margin-top: 8px;
}
summary {
	font: var(--qc-type-table);
	min-height: var(--row-height);
	padding: 4px 12px;
	border-radius: var(--qc-radius-small);
	color: var(--qc-ink);
	cursor: pointer;
	list-style: none;
}
summary::-webkit-details-marker {
	display: none;
}
.client > summary {
	min-height: max(var(--qc-height-control), var(--row-height));
	background: var(--qc-subtle);
	font: var(--qc-type-body);
	font-weight: 600;
}
.permission-tree summary:hover {
	background: var(--qc-selected);
}
summary:active {
	color: var(--qc-pressed);
}
summary:focus-visible {
	outline-offset: -3px;
}
.arrow {
	font-size: 14px;
	color: var(--qc-muted);
}
details[open] > summary .arrow {
	transform: rotate(90deg);
	color: var(--qc-action);
}
.count {
	margin-left: auto;
	color: var(--qc-soft);
	font: var(--qc-type-caption);
	white-space: nowrap;
}
.client > summary .count {
	font: var(--qc-type-table);
	font-weight: 600;
}
.module,
.operation {
	position: relative;
	margin-left: var(--indent);
}
.module::before,
.operation::before {
	content: '';
	position: absolute;
	left: calc(19px - var(--indent));
	top: 0;
	bottom: 0;
	border-left: 1px solid var(--qc-line);
}
.module:last-child::before,
.operation:last-child::before {
	bottom: auto;
	height: calc(var(--row-height) / 2);
}
.module::after,
.operation::after {
	content: '';
	position: absolute;
	left: calc(19px - var(--indent));
	top: calc(var(--row-height) / 2);
	width: calc(var(--indent) - 12px);
	border-top: 1px solid var(--qc-line);
	pointer-events: none;
}
.operation .el-checkbox {
	display: flex;
	margin: 0;
	min-height: var(--row-height);
	padding: 4px 12px;
	border-radius: var(--qc-radius-small);
	font-weight: 400;
}
.operation .el-checkbox:not(.is-disabled):hover {
	background: var(--qc-subtle);
}
.operation .el-checkbox.is-checked {
	font-weight: 600;
}
:deep(.el-checkbox.is-disabled.is-checked .el-checkbox__label) {
	color: var(--qc-action);
}
@media (max-width: 480px) {
	.permission-tree {
		--indent: 20px;
	}
}
@media (pointer: coarse) {
	.permission-tree {
		--row-height: var(--qc-height-touch);
	}
}
</style>
