import test from 'node:test'
import assert from 'node:assert/strict'
import { scopeChanges } from '../src/pages/org/scope-changes.ts'

const old = { id: 'old', user_id: 'supervisor', scope_type: 'REGION', scope_id: 'A' }
const region = { ...old, id: '', scope_id: 'B' }
const store = { ...old, id: '', scope_type: 'STORE', scope_id: 'C' }

test('replacing my only scope grants every new scope before revoking the old one', () => {
	assert.deepEqual(scopeChanges([old], [region, store], true), [region, store, old])
})

test('editing another supervisor still revokes outdated scopes first', () => {
	assert.deepEqual(scopeChanges([old], [region, store], false), [old, region, store])
})
