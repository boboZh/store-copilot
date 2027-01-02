import { HttpException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import { internalRequest, unavailable } from './base-platform.client';
import { iamId } from './wire';
import { internalV2, V2Request, V2Response, wireError } from './platform-v2';

export const statuses = {
  INVALID_REQUEST: 400,
  REAUTH_REQUIRED: 401,
  SESSION_REVOKED: 401,
  ACCESS_DENIED: 403,
  PRODUCT_NOT_SUBSCRIBED: 403,
  SCOPE_DENIED: 403,
  NOT_FOUND: 404,
  VERSION_CONFLICT: 409,
  ROLE_CONTEXT_CHANGED: 409,
  CURSOR_STALE: 409,
  REQUEST_CONFLICT: 409,
  RATE_LIMITED: 429,
  AUTH_STATE_UNAVAILABLE: 503,
  INTERNAL_ERROR: 500,
} as const;
export type RuntimeCode = keyof typeof statuses;
export class RuntimeFailure extends HttpException {
  constructor(
    readonly reason: RuntimeCode,
    readonly retry?: number,
    readonly upstreamId?: string,
  ) {
    super({ details: { reason, retry_after: retry, request_id: upstreamId } }, statuses[reason]);
  }
}
export function fail(reason: RuntimeCode): never {
  throw new RuntimeFailure(reason);
}
const routes = {
  readAuthState: 'auth-state',
  roleChoices: 'roles',
  searchNodes: 'nodes',
  storeNames: 'stores/batch',
  validateContext: 'context',
  resolveScope: 'scope',
  checkAccess: 'check',
  filterStores: 'filter',
  listCandidates: 'candidates',
  checkEligibility: 'eligibility',
  checkJob: 'jobs/check',
} as const;
type Route = keyof typeof routes;

@Injectable()
export class RuntimeV2 {
  constructor(private readonly config: ConfigService) {}
  async call<K extends Route>(tenant: string, key: K, body: V2Request<K>): Promise<V2Response<K>> {
    const schema = internalV2[key];
    const request = schema.request.safeParse(body);
    if (!iamId.safeParse(tenant).success) throw unavailable();
    // 完整来源不可按店分批。仅数组长度超限时保留原请求，由 IAM 拒绝。
    if (
      !request.success &&
      !(
        ['listCandidates', 'checkEligibility', 'checkAccess', 'checkJob'].includes(key) &&
        request.error.issues.every(
          (issue) =>
            issue.code === 'too_big' &&
            issue.maximum === 200 &&
            issue.path.length === 1 &&
            issue.path[0] === 'store_ids',
        )
      )
    )
      throw unavailable();
    const path = '/internal/iam/v2/tenants/' + tenant + '/' + routes[key];
    const result = await internalRequest(this.config, path, request.success ? request.data : body);
    if (result.status !== 200) {
      const parsed = wireError.safeParse(result.data);
      if (!parsed.success || statuses[parsed.data.code] !== result.status) throw unavailable();
      const { code, retry_after, request_id } = parsed.data;
      const wait = z
        .string()
        .regex(/^\d{1,5}$/)
        .safeParse(result.retryAfter);
      throw new RuntimeFailure(
        code,
        wait.success && Number(wait.data) <= 86400 ? Number(wait.data) : retry_after,
        request_id,
      );
    }
    if (!request.success) throw unavailable();
    const parsed = schema.response.safeParse(result.data);
    if (!parsed.success) throw unavailable();
    return parsed.data as V2Response<K>;
  }
}
