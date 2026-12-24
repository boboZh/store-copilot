import { createMemoryHistory, createRouter, isNavigationFailure, NavigationFailureType } from 'vue-router'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createSessionGuard } from '../src/utils/session-navigation.ts'

for (const outcome of ['timeout', 'changed identity']) {
	test('cancelled navigation ignores a late ' + outcome, async t => {
		const pending = []
		const user = {
			userId: 'current',
			$reset: t.mock.fn(),
			restore: signal => new Promise((resolve, reject) => pending.push({ signal, resolve, reject })),
		}
		const identity = { check: () => true, loginTarget: () => '', reload: t.mock.fn() }
		const router = createRouter({ history: createMemoryHistory(), routes: [] })
		const guard = createSessionGuard(user, identity, router)
		const first = guard('/org')
		const second = guard('/member')
		assert.equal(pending[0].signal.aborted, true)
		assert.equal(pending[1].signal.aborted, false)
		pending[1].resolve(true)
		assert.equal(await second, true)
		if (outcome === 'timeout') pending[0].reject(new Error('timeout'))
		else pending[0].resolve(false)
		assert.equal(await first, false)
		assert.equal(user.$reset.mock.callCount(), 0)
		assert.equal(identity.reload.mock.callCount(), 0)
	})
}

for (const outcome of ['timeout', 'changed identity']) {
	test('returning to the current menu cancels restoration before a late ' + outcome, async t => {
		const router = createRouter({
			history: createMemoryHistory(),
			routes: ['/member', '/org', '/login'].map(path => ({ path, component: {} })),
		})
		await router.push('/member')
		const { promise: started, resolve: start } = Promise.withResolvers()
		const pending = Promise.withResolvers()
		const user = {
			userId: 'current',
			$reset: t.mock.fn(),
			restore(signal) {
				start(signal)
				return pending.promise
			},
		}
		const identity = { check: () => true, loginTarget: () => '', reload: t.mock.fn() }
		const guard = createSessionGuard(user, identity, router)
		router.beforeEach(to => guard(to.path))
		const first = router.push('/org')
		const signal = await started
		const failure = await router.push('/member')
		assert.ok(isNavigationFailure(failure, NavigationFailureType.duplicated))
		assert.equal(signal.aborted, true)
		if (outcome === 'timeout') pending.reject(new Error('timeout'))
		else pending.resolve(false)
		await first
		assert.equal(router.currentRoute.value.path, '/member')
		assert.equal(user.$reset.mock.callCount(), 0)
		assert.equal(identity.reload.mock.callCount(), 0)
	})
}
