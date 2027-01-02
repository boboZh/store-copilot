<template>
	<GcPage title="离职交接" subheading="核对原任职的未结工作和默认职责">
		<template #pageContainer>
			<Departures :stores="[]" :role-label="id => id" :scope-label="() => ''" />
		</template>
	</GcPage>
</template>
<script setup lang="ts">
import GcPage from '@/components/custom-page/index.vue'
import Departures from './Departures.vue'
</script>
