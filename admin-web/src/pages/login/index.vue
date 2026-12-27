<template>
	<main>
		<section>
			<img src="@/assets/images/logo.png" alt="" width="48" height="48" />
			<h1>Store Copilot</h1>
			<p>请使用个人账号，通过短信或密码登录。可在统一登录页找回密码，IAM 专用管理员账号无法登录业务系统。</p>
			<el-alert v-if="message" type="error" :title="message" :closable="false" />
			<button type="button" :disabled="remaining > 0" @click="login">
				{{ remaining > 0 ? remaining + ' 秒后可重新登录' : '使用个人账号登录' }}
			</button>
		</section>
	</main>
</template>
<script setup lang="ts">
import { ElMessage } from 'element-plus'
import { loginRetrySeconds } from '@/utils/iam'
import { IdentityBusyError } from '@/utils/session-sync'
import { computed, ref, watchEffect } from 'vue'
import { useRoute } from 'vue-router'
import { identity } from '@/utils/identity'
import { loginUrl } from '@/utils/request'
const route = useRoute()
const remaining = ref(0)
watchEffect(onCleanup => {
	const { error, retry_until } = route.query
	let timer: number
	function tick() {
		const seconds = loginRetrySeconds(error, retry_until)
		remaining.value = seconds
		if (seconds > 0) timer = window.setTimeout(tick, 1000)
	}
	tick()
	onCleanup(() => window.clearTimeout(timer))
})

async function login() {
	if (remaining.value > 0) return
	try {
		await identity.login(loginUrl)
	} catch (error) {
		ElMessage.error(error instanceof IdentityBusyError ? error.message : '无法发起登录，请刷新后重试。')
	}
}
const message = computed(() => {
	switch (route.query.error) {
		case 'invitation':
			return '已加入企业，受邀产品暂时无法打开，请联系管理员。'
		case 'portal':
			return '本站已退出，尚未确认企业会话已撤销。请前往企业登录门户确认退出。'
		case 'client':
			return '登录客户端配置异常，请联系系统管理员检查单点登录配置。'
		case 'tenant':
			return '暂无可用企业，请联系企业管理员确认成员资格。'
		case 'subscription':
			return '当前企业订阅不可用，请联系企业管理员确认产品订阅。'
		case 'denied':
			return '暂无业务权限，请联系管理员。'
		case 'limited':
			return '登录请求过于频繁，请稍后重试。'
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
button:disabled {
	cursor: not-allowed;
	opacity: 0.65;
}
button:enabled:hover {
	background: #3156ca;
}
</style>
