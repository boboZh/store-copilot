<template>
	<main>
		<section>
			<img src="@/assets/images/qingchu-inspection.svg" alt="青楚巡店" width="126" height="34" />
			<h1>登录管理后台</h1>
			<p>
				请使用短信验证码或密码登录。
				<br />
				忘记密码？可在统一登录页找回。
			</p>
			<el-alert v-if="message" type="error" :title="message" :closable="false" />
			<button type="button" :disabled="remaining > 0" @click="login">
				{{ remaining > 0 ? remaining + ' 秒后可重新登录' : '使用个人账号登录' }}
			</button>
			<p class="notice">IAM 专用管理员账号无法登录业务系统。</p>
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
	overflow: auto;
	padding: 20px 16px;
	background: #f2f6f5;
	color: #142e2b;
}
section {
	width: min(100%, 420px);
	padding: clamp(24px, 6vw, 40px);
	background: white;
	border: 1px solid #d6e2df;
	border-radius: 16px;
	box-shadow: 0 8px 24px #103d370a;
}
img {
	display: block;
	object-fit: contain;
}
h1 {
	font-size: 24px;
	font-weight: 600;
	line-height: 1.4;
	margin: 32px 0 8px;
}
p {
	color: #526b67;
	line-height: 1.7;
	margin: 0;
	text-wrap: balance;
}
.notice {
	margin-top: 16px;
	font-size: 13px;
	text-align: center;
}
.el-alert {
	margin-top: 16px;
	--el-alert-bg-color: #ffecee;
	--el-color-error: #b12c36;
}
button {
	display: block;
	width: 100%;
	min-height: 48px;
	margin-top: 24px;
	border: 0;
	border-radius: 10px;
	font: inherit;
	font-size: 16px;
	font-weight: 600;
	cursor: pointer;
	background: #006e61;
	color: white;
}
button:enabled:hover {
	background: #00594f;
}
button:enabled:active {
	background: #064a43;
}
button:focus-visible {
	outline: 3px solid #00796c;
	outline-offset: 3px;
}
button:disabled {
	cursor: not-allowed;
	background: #e5ebe9;
	color: #5c6d68;
}
</style>
