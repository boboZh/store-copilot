<template>
	<div class="page">
		<LayoutHeader v-if="user.tenantId" />
		<div class="content">
			<img class="img" src="@/assets/images/empty.png" />
			<p class="text">{{ message }}</p>
			<CustomAuth permission="home:view">
				<el-button type="primary" @click="router.push('/')">返回首页</el-button>
			</CustomAuth>
		</div>
	</div>
</template>

<script setup lang="ts">
import LayoutHeader from '@/layout/LayoutHeader.vue'
import userModule from '@/store/user.module'
import { useRouter } from 'vue-router'

const user = userModule()

withDefaults(defineProps<{ message?: string }>(), { message: '页面不存在' })
const router = useRouter()
</script>

<style lang="scss" scoped>
.page {
	width: 100%;
	height: 100vh;
	background: #fff;
	.content {
		position: absolute;
		left: 50%;
		top: 50%;
		transform: translate(-50%, -80%);
		text-align: center;
		.img {
			width: 180px;
		}
		.text {
			font-size: 16px;
			margin-top: 50px;
			color: #4c4c4c;
		}
	}
}
</style>
