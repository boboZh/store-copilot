<template>
	<slot v-if="allowed" />
</template>

<script lang="ts">
export default { name: 'CustomAuth' }
</script>

<script setup lang="ts">
import { computed } from 'vue'
import userModule from '@/store/user.module'
import { hasPermission } from '@/utils/permission'
import type { Permission } from '@/utils/permission'

const props = defineProps<{ permission?: Permission }>()
const user = userModule()
const allowed = computed(() => hasPermission(props.permission, user.permissions))
</script>
