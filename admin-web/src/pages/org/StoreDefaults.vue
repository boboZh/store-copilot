<template>
	<GcPage title="门店默认人" subheading="更换默认人不会转移已经派出的工作">
		<template #pageContainer>
			<section class="qc-panel">
				<h2>{{ p.view_name || '当前门店' }}</h2>
				<p>门店 ID {{ id }}</p>
				<el-button type="primary" @click="open = true">查看默认职责</el-button>
				<DefaultsDialog
					v-if="open"
					:store="{ id, name: p.view_name || '当前门店', store_code: id }"
					@close="open = false"
				/>
			</section>
		</template>
	</GcPage>
</template>
<script setup lang="ts">
import { ref } from 'vue'
import GcPage from '@/components/custom-page/index.vue'
import DefaultsDialog from './DefaultsDialog.vue'
import userModule from '@/store/user.module'
const p = userModule().profile!.platform!
const id = p.view?.kind === 'STORE' ? p.view.id : ''
const open = ref(false)
</script>
<style scoped>
section {
	padding: 24px;
}
p {
	margin: 12px 0 20px;
	color: #627d74;
	overflow-wrap: anywhere;
}
</style>
