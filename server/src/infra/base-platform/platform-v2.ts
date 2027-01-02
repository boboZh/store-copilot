import { z } from 'zod';
import { iamId as id, iamVersion as version } from './wire';

// 与 test/platform-v2/consumer 的 operationId 一一对应。只解析已由 parseWire 检查的 JSON。
const text = (max: number) =>
  z
    .string()
    .regex(/\S/)
    .refine((s) => Array.from(s).length <= max);
const name = text(100);
const cursor = text(2048);
const page = { cursor: cursor.optional(), limit: z.number().int().min(1).max(100).optional() };
const next = { next_cursor: cursor.optional() };
const context_version = z.string().regex(/^[1-9][0-9]{0,18}$/);
const session_ref = z.string().regex(/^[a-f0-9]{64}$/);
export const contextHeaders = z
  .object({ 'x-session-ref': session_ref, 'x-context-version': context_version })
  .strict();
export const switchHeaders = contextHeaders.extend({ 'idempotency-key': id });
export const wireError = z
  .object({
    code: z.enum([
      'INVALID_REQUEST',
      'SESSION_REVOKED',
      'REAUTH_REQUIRED',
      'ACCESS_DENIED',
      'PRODUCT_NOT_SUBSCRIBED',
      'SCOPE_DENIED',
      'NOT_FOUND',
      'VERSION_CONFLICT',
      'ROLE_CONTEXT_CHANGED',
      'CURSOR_STALE',
      'REQUEST_CONFLICT',
      'RATE_LIMITED',
      'AUTH_STATE_UNAVAILABLE',
      'INTERNAL_ERROR',
    ]),
    message: text(300),
    request_id: text(128),
    retry_after: z.number().int().min(0).max(86400).optional(),
  })
  .strict();

function unique<T extends z.ZodTypeAny>(
  type: T,
  min: number,
  max: number,
  key: (item: z.output<T>) => string,
) {
  return z
    .array(type)
    .min(min)
    .max(max)
    .refine((items) => new Set(items.map(key)).size === items.length, '重复业务键');
}
const ids = (min = 0) => unique(id, min, 200, (x) => x);
const operation = z
  .string()
  .max(100)
  .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
const operations = unique(operation, 1, 32, (x) => x);
const available_actions = unique(operation, 0, 32, (x) => x);
const purpose = z.enum(['NEW', 'OPEN', 'HISTORY']);
const versions = { org_authz_version: version, authz_version: version };
const directory = { org_authz_version: version, org_directory_version: version };
const subject = z.object({ account_id: id, membership_id: id, client_id: name, sid: id }).strict();
const binding = z.object({ role_id: id, grant_id: id }).strict();
const view = z.union([
  z.object({ kind: z.literal('TENANT') }).strict(),
  z.object({ kind: z.enum(['ORG', 'STORE']), id }).strict(),
]);
const context = binding.extend({ view, context_version });
const selected = { subject, context, ...versions };
const role = { role_id: id, grant_id: id.optional() };
const selection = z.object({ ...role, view: view.optional() }).strict();
const seconds = z.number().int().min(0).max(253402300799);
const authState = z
  .object({
    ...directory,
    account_token_version: version,
    tenant_version: version,
    membership_version: version,
    entitlement_version: version,
    subscription_starts_at: seconds,
    subscription_expires_at: seconds.nullable(),
    session_expires_at: seconds,
    authz_version: version,
    session_authz_version: version,
  })
  .strict();
const choice = binding.extend({
  name,
  scope_type: z.enum(['TENANT', 'ORG_SUBTREE', 'ASSIGNED_STORES', 'OWN_STORES', 'SELF']),
  can_use_tenant_view: z.boolean(),
});
const choices = z
  .object({ ...versions, ...next, items: unique(choice, 0, 100, (x) => x.grant_id) })
  .strict();
const profileBase = subject
  .omit({ sid: true })
  .extend({ tenant_id: id, display_name: name, context_version, session_ref });
const profile = z.union([
  profileBase.extend({ access: z.enum(['NONE', 'BASIC', 'SELECT_ROLE']) }),
  profileBase.extend({ access: z.literal('SELECT_VIEW'), selection: binding }),
  profileBase.extend({
    access: z.literal('READY'),
    selection: binding,
    view,
    view_name: name.optional(),
    available_actions: available_actions.optional(),
  }),
]);

const kind = z.enum(['HQ', 'REGION', 'AREA', 'DEPARTMENT', 'STORE']);
const status = z.enum(['ACTIVE', 'DISABLED', 'ARCHIVED']);
const ancestor = z.object({ id, kind: kind.exclude(['STORE']), name }).strict();
const baseNode = z
  .object({
    id,
    name,
    status,
    effective_status: status,
    revision: version,
    directory_version: version.optional(),
    ancestor_path: unique(ancestor, 0, 32, (x) => x.id).optional(),
  })
  .strict();
const date = z
  .string()
  .date()
  .regex(/^(?!0000)/)
  .nullable();
export const node = z.union([
  baseNode.extend({ kind: z.literal('HQ') }),
  baseNode.extend({ kind: kind.exclude(['STORE', 'HQ']), parent_id: id }),
  baseNode.extend({
    kind: z.literal('STORE'),
    parent_id: id,
    store_code: text(64),
    address: text(500).nullable().optional(),
    lifecycle_stage: z.enum(['PREPARING', 'RAMP_UP', 'REGULAR']),
    planned_opening_date: date,
    actual_opening_date: date,
  }),
]);
const nodes = (max: number) => unique(node, 0, max, (x) => x.id);
const nodeQuery = z
  .object({
    ...role,
    ...page,
    purpose,
    query: name.optional(),
    parent_id: id.optional(),
    kind: kind.optional(),
  })
  .strict();
const nodePage = z
  .object({ ...directory, ...next, items: nodes(100) })
  .partial({ org_directory_version: true })
  .strict();
const storeQuery = z.object({ ...selected, store_ids: ids(1), purpose, operation }).strict();

const allowed = { allowed: z.literal(true), restriction: z.enum(['NONE', 'SELF']) };
const denied = { allowed: z.literal(false), restriction: z.literal('DENY') };
const result = z.union([
  z.object({ operation, ...allowed }).strict(),
  z.object({ operation, ...denied }).strict(),
]);
const operation_results = unique(result, 1, 32, (x) => x.operation);
const cached = z.object({ ...versions, max_age_seconds: z.number().int().min(0).max(30) }).strict();
const scope = z.union([
  cached.extend({ ...denied, mode: z.literal('NONE') }),
  cached.extend({ ...allowed, mode: z.enum(['ALL_TENANT', 'FILTER_REQUIRED']) }),
  cached.extend({ ...allowed, mode: z.literal('STORE_IDS'), store_ids: ids(1) }),
  cached.extend({ ...allowed, mode: z.literal('SUBTREE_ROOTS'), root_node_ids: ids(1) }),
]);
const decision = z.union([
  cached.extend({ ...allowed, operation_results }),
  cached.extend({ ...denied, operation_results }),
]);
const targets = { operations, store_ids: ids(), purpose };
const job_purpose = z.string().regex(/^[A-Z][A-Z0-9_]{0,31}$/);
const operator = z.object({ ...selected, operation }).strict();
const candidate = {
  candidate_scope: z.enum(['ALLOW_SELF', 'EXCLUDE_SELF']),
  purpose,
  required_operations: operations,
  store_ids: ids(),
};
const query = z.object({ ...candidate, ...page, membership_ids: ids(1).optional() }).strict();
const batch = z.object({ ...candidate, membership_ids: ids(1) }).strict();
const people = unique(
  z.object({ membership_id: id, display_name: name }).strict(),
  0,
  100,
  (x) => x.membership_id,
);
const eligibility = unique(
  z.object({ membership_id: id, eligible: z.boolean() }).strict(),
  1,
  200,
  (x) => x.membership_id,
);

export const internalV2 = {
  readAuthState: { request: subject, response: authState },
  roleChoices: { request: z.object({ subject, ...page }).strict(), response: choices },
  searchNodes: { request: nodeQuery.extend({ subject, ...versions }), response: nodePage },
  storeNames: {
    request: storeQuery,
    response: z.object({ ...directory, items: nodes(200) }).strict(),
  },
  validateContext: {
    request: selection.extend({ subject, ...versions }),
    response: z
      .object({ ...versions, valid: z.literal(true), binding, view_name: name.optional() })
      .strict(),
  },
  resolveScope: {
    request: z.object({ ...selected, operation, purpose }).strict(),
    response: scope,
  },
  checkAccess: { request: z.object({ ...selected, ...targets }).strict(), response: decision },
  filterStores: {
    request: storeQuery,
    response: z.object({ ...versions, included: ids(), restriction: allowed.restriction }).strict(),
  },
  listCandidates: {
    request: z.union([query.extend({ operator }), query.extend({ job_purpose })]),
    response: z.object({ items: people, ...next, org_authz_version: version }).strict(),
  },
  checkEligibility: {
    request: z.union([batch.extend({ operator }), batch.extend({ job_purpose })]),
    response: z.object({ items: eligibility, org_authz_version: version }).strict(),
  },
  syncDirectory: {
    request: z
      .object({
        since_directory_version: version.optional(),
        org_directory_version: version.optional(),
        cursor: cursor.optional(),
        limit: z.number().int().min(1).max(500).optional(),
      })
      .strict(),
    response: z.object({ ...directory, ...next, items: nodes(500) }).strict(),
  },
  checkJob: {
    request: z.object({ job_purpose, membership_id: id, binding, ...targets }).strict(),
    response: decision.refine((r) => r.max_age_seconds === 0),
  },
};
export const meV2 = {
  getProfile: { request: z.object({ actions: operations.optional() }).strict(), response: profile },
  getChoices: { request: z.object(page).strict(), response: choices },
  getNodes: { request: nodeQuery, response: nodePage },
  switchContext: { request: selection, response: profile },
  checkMyActions: {
    request: z
      .object({ operations, store_ids: ids().optional(), purpose: purpose.optional() })
      .strict(),
    response: z.object({ available_actions, operation_results }).strict(),
  },
};
type Contracts = typeof internalV2 & typeof meV2;
export type V2Request<K extends keyof Contracts> = z.input<Contracts[K]['request']>;
export type V2Response<K extends keyof Contracts> = z.output<Contracts[K]['response']>;
