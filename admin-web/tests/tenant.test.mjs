import test from 'node:test'
import assert from 'node:assert/strict'
import axios from 'axios'
import { bindTenant, contextHeaders } from '../src/utils/tenant.ts'

test('session bootstrap needs no tenant and business calls require the tab tenant', async () => {
	const sent = []
	const client = axios.create({
		adapter: async config => {
			if (!config.url.startsWith('/v1/bff/')) assert.equal(config.headers.get('X-Expected-User-Id'), 'user')
			assert.equal(config.headers.get('X-CSRF-Token'), config.method === 'get' ? undefined : 'session-token')
			sent.push(config.headers.get('X-Expected-Tenant-Id'))
			return {
				config,
				status: 200,
				data: {},
				headers: {
					'x-session-ref': config.headers.get('X-Session-Ref'),
					'x-context-version': config.headers.get('X-Context-Version'),
				},
				statusText: 'OK',
			}
		},
	})
	let tenant = ''
	let current = true
	const profile = { account_id: 'user', session_ref: 'a'.repeat(64), context_version: '9007199254740993' }
	bindTenant(
		client,
		() => (tenant ? { ...profile, tenant_id: tenant } : null),
		() => current,
		() => 'session-token',
	)
	await client.get('/v1/bff/session')
	await assert.rejects(client.get('/v1/regions'), /租户/)
	tenant = 'A'
	await client.get('/v1/regions')
	await client.put('/v1/rules', {}, { headers: { 'X-Expected-Tenant-Id': 'B', ...contextHeaders(profile) } })
	await client.post('/v1/bff/switch-tenant', { tenant_id: 'B' })
	const opened = contextHeaders(profile)
	profile.context_version = '9007199254740995'
	await assert.rejects(client.put('/v1/rules', {}, { headers: opened }), /角色/)
	await assert.rejects(client.put('/v1/rules', {}), /角色/)
	current = false
	await assert.rejects(client.post('/v1/regions'), /身份/)
	assert.deepEqual(sent, [undefined, 'A', 'A', undefined])
})
