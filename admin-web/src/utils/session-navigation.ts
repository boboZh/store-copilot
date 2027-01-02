import axios from 'axios'
import { isNavigationFailure, NavigationFailureType, type Router } from 'vue-router'

interface SessionUser {
	userId: string
	restore(signal: AbortSignal, path: string): Promise<boolean>
	$reset(): void
}

interface Identity {
	loginTarget(): string
	check(): boolean
	reload(): void
}

export function createSessionGuard(user: SessionUser, identity: Identity, router: Router) {
	// A cancelled guard can finish after the next navigation has restored its session.
	let restoration: AbortController | undefined
	// Clicking the current route replaces the pending navigation without running beforeEach.
	router.afterEach((_to, _from, failure) => {
		if (isNavigationFailure(failure, NavigationFailureType.duplicated)) restoration?.abort()
	})
	return async (path: string) => {
		restoration?.abort()
		restoration = new AbortController()
		const { signal } = restoration
		if (path === '/login') return true
		const login = identity.loginTarget()
		if (login) return '/' + login
		try {
			const restored = await user.restore(signal, path)
			if (signal.aborted || !identity.check()) return false
			if (!restored) {
				identity.reload()
				return false
			}
		} catch (error) {
			if (signal.aborted || !identity.check()) return false
			const status = axios.isAxiosError(error) ? error.response?.status : undefined
			// The interceptor coordinates authenticated 401s with any pending identity change.
			if (status === 401 && user.userId) return false
			user.$reset()
			if (status === 401) return '/login'
			return { path: '/login', query: { error: status === 403 ? 'denied' : 'service' } }
		}
		return true
	}
}
