import { readFile } from 'node:fs/promises';
import { request } from 'node:https';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { z } from 'zod';
import { ConfigService } from '@nestjs/config';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCode } from '../../common/exceptions/error-code.enum';

import { iamId, iamVersion, parseWire } from './wire';
export interface AuthStateQuery {
  accountId: string;
  membershipId: string;
  tenantId: string;
  productCode: string;
  sid: string;
}

export function unavailable(details: unknown = { reason: 'AUTH_STATE_UNAVAILABLE' }) {
  return new BusinessException(
    ErrorCode.EXTERNAL_SERVICE_ERROR,
    '授权状态暂不可用',
    HttpStatus.SERVICE_UNAVAILABLE,
    details,
  );
}

export abstract class BasePlatformClient {
  abstract recover(query: AuthStateQuery): Promise<unknown>;
}

@Injectable()
export class HttpBasePlatformClient extends BasePlatformClient {
  constructor(private readonly config: ConfigService) {
    super();
  }

  async recover(query: AuthStateQuery) {
    const result = await internalRequest(this.config, '/internal/iam/auth-state', query);
    if (result.status === 404 && result.data?.code === 'AUTH_CONTEXT_NOT_FOUND')
      throw new UnauthorizedException({
        message: '登录已撤销',
        details: upstreamDetails('SESSION_REVOKED', result.data.request_id),
      });
    if (result.status !== 200) throw internalFailure(result);
    return result.data;
  }
}

interface InternalResponse {
  status: number;
  data: Record<string, unknown>;
  retryAfter?: string;
}
export function upstreamDetails(reason: string, requestId: unknown, retry?: string | null) {
  return {
    reason,
    ...(typeof requestId === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(requestId)
      ? { request_id: requestId }
      : {}),
    ...(retry && /^\d{1,9}$/.test(retry) ? { retry_after: Number(retry) } : {}),
  };
}
export function internalFailure({ status, data, retryAfter }: InternalResponse, directory = false) {
  const details = (reason: string) => upstreamDetails(reason, data?.request_id, retryAfter);
  if (status === 429)
    return new BusinessException(
      ErrorCode.TOO_MANY_REQUESTS,
      '请求过于频繁，请稍后重试',
      429,
      details('RATE_LIMITED'),
    );
  if (directory && status === 400 && data?.code === 'INVALID_REQUEST')
    return new BadRequestException({
      message: '请核对成员检索条件',
      details: details('INVALID_REQUEST'),
    });
  if (status === 403 && data?.code === 'PRODUCT_NOT_SUBSCRIBED')
    return new ForbiddenException({
      message: '当前企业订阅不可用',
      details: details('PRODUCT_NOT_SUBSCRIBED'),
    });
  return unavailable(details('AUTH_STATE_UNAVAILABLE'));
}

export async function internalRequest(
  config: ConfigService,
  path: string,
  body?: unknown,
  timeoutMs?: number,
): Promise<InternalResponse> {
  const directory = /^\/internal\/iam\/v2\/tenants\/[0-9a-f-]{36}\/directory$/.test(path);
  const prefix = directory ? 'IAM_DIRECTORY' : 'IAM_MEMBERS';
  const base = config.get<string>(prefix + '_URL');
  const cert = config.get<string>(prefix + '_CERT');
  const key = config.get<string>(prefix + '_KEY');
  const ca = config.get<string>(prefix + '_CA');
  if (directory && (!base || !/^https:\/\/[^/?#@\s]+\/?$/.test(base))) throw unavailable();
  if (path.includes('/wechat/')) {
    if (
      config.get('IAM_SERVICE_ID') !== 'store-worker' ||
      !body ||
      !base ||
      !/^https:\/\/[^/?#@\s]+\/?$/.test(base) ||
      !/^\/internal\/iam\/(wechat\/access-token|tenants\/[0-9a-f-]{36}\/wechat\/recipients\/resolve)$/.test(
        path,
      )
    )
      throw unavailable();
  }
  if (!base?.startsWith('https://') || !cert || !key) throw unavailable();

  try {
    const signal = AbortSignal.timeout(timeoutMs ?? Number(config.getOrThrow('IAM_TIMEOUT_MS')));
    const [certificate, privateKey, authority] = await Promise.all([
      readFile(cert, { signal }),
      readFile(key, { signal }),
      ca ? readFile(ca, { signal }) : undefined,
    ]);
    return await new Promise<InternalResponse>((resolve, reject) => {
      const req = request(
        new URL(path, base),
        {
          method: body ? 'POST' : 'GET',
          cert: certificate,
          key: privateKey,
          ca: authority,
          signal,
          headers: body ? { 'content-type': 'application/json' } : {},
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('error', reject);
          res.on('data', (chunk) => {
            chunks.push(chunk);
            size += chunk.length;
            if (size > (directory ? 16 : 1) * 1024 * 1024) res.destroy(unavailable());
          });
          res.on('end', () => {
            try {
              const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
              const data = z.record(z.unknown()).parse(parseWire(raw));
              resolve({
                status: res.statusCode ?? 0,
                data,
                retryAfter: res.headers['retry-after'],
              });
            } catch {
              reject(unavailable());
            }
          });
        },
      );
      req.on('error', reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  } catch {
    throw unavailable();
  }
}

const fixture = z.object({
  phone: z.string().regex(/^1\d{10}$/),
  account_id: iamId,
  tenant_id: iamId,
  membership_id: iamId,
  membership_version: iamVersion,
  tenant_name: z.string().min(1),
  scope: z.string(),
  access_token: z.string().min(1),
  refresh_token: z.string().regex(/^[\w-]{43}$/),
});

@Injectable()
export class MockBasePlatformClient extends BasePlatformClient {
  // No implicit active accounts. Tests seed only the exact identities under test.
  private readonly states = new Map<string, unknown>();

  private readonly fixtures: z.infer<typeof fixture>[];

  constructor(raw = '[]') {
    super();
    try {
      this.fixtures = z.array(fixture).parse(JSON.parse(raw));
    } catch {
      throw new Error('Invalid IAM test phone fixtures');
    }
  }

  findByPhone(phone: string) {
    const matches = this.fixtures.filter((row) => row.phone === phone);
    if (new Set(matches.map((row) => row.account_id)).size > 1) throw unavailable();
    return matches;
  }

  private key(query: AuthStateQuery) {
    return JSON.stringify([
      query.accountId,
      query.tenantId,
      query.membershipId,
      query.productCode,
      query.sid,
    ]);
  }

  setState(query: AuthStateQuery, value: unknown) {
    this.states.set(this.key(query), value);
  }

  async recover(query: AuthStateQuery) {
    const state = this.states.get(this.key(query));
    if (!state) throw unavailable();
    return state;
  }
}
