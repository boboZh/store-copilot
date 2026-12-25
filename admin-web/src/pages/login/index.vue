<template>
	<main>
		<section>
			<img src="@/assets/images/logo.png" alt="" width="48" height="48" />
			<h1>Store Copilot</h1>
			<p>青楚巡店门店管理后台</p>
			<el-alert v-if="message" type="error" :title="message" :closable="false" />
			<button type="button" @click="login">使用企业账号登录</button>
		</section>
	</main>
</template>
<script setup lang="ts">
import { ElMessage } from 'element-plus'
import { IdentityBusyError } from '@/utils/session-sync'
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { identity } from '@/utils/identity'
import { loginUrl } from '@/utils/request'
const route = useRoute()
async function login() {
	try {
		await identity.login(loginUrl)
	} catch (error) {
		ElMessage.error(error instanceof IdentityBusyError ? error.message : '无法发起登录，请刷新后重试。')
	}
}
const message = computed(() => {
	switch (route.query.error) {
		case 'portal':
			return '本站已退出，尚未确认企业会话已撤销。请前往企业登录门户确认退出。'
		case 'denied':
			return '暂无业务权限，请联系管理员。'
		case 'service':
			return '暂时无法获取登录状态，请稍后重试。'
		case 'sso':
			return '登录未完成，请重新登录。'
		default:
			return ''
	}
})
</script>
<style scoped>
main {
	height: 100%;
	display: grid;
	place-items: center;
	background: linear-gradient(145deg, #e8efff, #f8f9fc);
}
section {
	width: min(380px, 92vw);
	padding: 42px 36px;
	background: white;
	border-radius: 16px;
	text-align: center;
	box-shadow: 0 12px 40px #28478b14;
}
h1 {
	font-size: 26px;
	margin: 16px 0 8px;
}
p {
	color: #626b82;
	margin-bottom: 28px;
}
button {
	width: 100%;
	border: 0;
	font: inherit;
	cursor: pointer;
	display: block;
	padding: 14px;
	background: #4269df;
	color: white;
	border-radius: 7px;
	margin-top: 16px;
}
button:hover {
	background: #3156ca;
}
</style>
