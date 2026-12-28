import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { clientId } from '../../config';
import { internalRequest } from '../../infra/base-platform/base-platform.client';
import { iamId, iamVersion } from '../../infra/base-platform/wire';

const text = z.string().regex(/\S/);
const token = z
  .object({
    app_id: text,
    access_token: text,
    expires_in: iamVersion,
    token_version: iamId,
  })
  .strict();
const absent = z.object({ membership_id: iamId, status: z.literal('UNAVAILABLE') }).strict();
const binding = z
  .object({ membership_id: iamId, status: z.literal('AVAILABLE'), binding_id: iamId })
  .strict();
const recipient = binding.extend({ openid: text });
const consent = z
  .object({ app_id: text, items: z.array(z.union([absent, binding])).length(1) })
  .strict();
const delivery = z
  .object({
    app_id: text,
    items: z
      .array(z.union([absent, recipient]))
      .min(1)
      .max(200),
  })
  .strict();
const failure = z.object({ code: text, message: text, request_id: iamId }).strict();

export class WechatIamError extends Error {
  constructor(
    readonly reason: 'CONFIGURATION' | 'PRODUCT_NOT_SUBSCRIBED' | 'RATE_LIMITED' | 'UNAVAILABLE',
    readonly retryAfter?: number,
  ) {
    super(reason);
  }
}
function invalid(): never {
  throw new WechatIamError('CONFIGURATION');
}

export type WechatTarget = { clientId: string; appId: string };

// Constructed by the notification worker only. No recipient or credential cache here.
export class WechatIam {
  constructor(
    private readonly config: ConfigService,
    private readonly target: WechatTarget,
  ) {}

  private async post<T>(
    operation: 'WECHAT_TOKEN' | 'WECHAT_RECIPIENT',
    path: string,
    fields: Record<string, unknown>,
    decode: (data: unknown) => T,
  ) {
    const started = Date.now();
    let correlation: string = randomUUID();
    let outcome = 'OK';
    try {
      if (
        this.config.get('IAM_SERVICE_ID') !== 'store-worker' ||
        this.config.get('BASE_PLATFORM_MODE') !== 'http' ||
        !clientId.safeParse(this.target.clientId).success ||
        !text.safeParse(this.target.appId).success ||
        this.target.clientId !== this.config.get('IAM_MINI_CLIENT_ID')
      )
        invalid();
      const timeoutKey =
        operation === 'WECHAT_TOKEN' ? 'WECHAT_TOKEN_TIMEOUT_MS' : 'WECHAT_RECIPIENT_TIMEOUT_MS';
      const response = await internalRequest(
        this.config,
        path,
        {
          client_id: this.target.clientId,
          ...fields,
        },
        Number(this.config.get(timeoutKey, 3000)),
      );
      if (response.status === 200) return decode(response.data);
      const error = failure.safeParse(response.data);
      if (error.success) {
        const { code, request_id } = error.data;
        correlation = request_id;
        if (
          response.status === 403 &&
          code === 'PRODUCT_NOT_SUBSCRIBED' &&
          operation === 'WECHAT_RECIPIENT'
        )
          throw new WechatIamError('PRODUCT_NOT_SUBSCRIBED');
        if (response.status === 429 && code === 'RATE_LIMITED')
          throw new WechatIamError(
            'RATE_LIMITED',
            /^\d{1,9}$/.test(response.retryAfter ?? '') ? Number(response.retryAfter) : undefined,
          );
      }
      if ([400, 401, 403].includes(response.status)) invalid();
      throw new WechatIamError('UNAVAILABLE');
    } catch (error) {
      const safe = error instanceof WechatIamError ? error : new WechatIamError('UNAVAILABLE');
      outcome = safe.reason;
      throw safe;
    } finally {
      const log = {
        service: 'store-worker',
        operation,
        product: this.config.get('IAM_PRODUCT_CODE'),
        correlation,
        elapsedMs: Date.now() - started,
        outcome,
      };
      if (outcome === 'OK') Logger.debug(log, 'WechatIam');
      else Logger.warn(log, 'WechatIam');
    }
  }

  accessToken(rejectedVersion?: string) {
    if (rejectedVersion !== undefined && !iamId.safeParse(rejectedVersion).success) invalid();
    return this.post(
      'WECHAT_TOKEN',
      '/internal/iam/wechat/access-token',
      rejectedVersion ? { rejected_version: rejectedVersion } : {},
      (data) => {
        const response = token.parse(data);
        if (response.app_id !== this.target.appId) invalid();
        return response;
      },
    );
  }

  private path() {
    return '/internal/iam/tenants/' + requestContext.requireTenant() + '/wechat/recipients/resolve';
  }

  verifyConsent(membershipId: string, sessionRef: string) {
    if (!iamId.safeParse(membershipId).success || !/^[a-f0-9]{64}$/.test(sessionRef)) invalid();
    return this.post(
      'WECHAT_RECIPIENT',
      this.path(),
      { membership_ids: [membershipId], consent_session_ref: sessionRef },
      (data) => {
        const response = consent.parse(data);
        if (response.app_id !== this.target.appId) invalid();
        const item = response.items[0];
        if (item.membership_id !== membershipId) throw new WechatIamError('UNAVAILABLE');
        return item;
      },
    );
  }

  resolveRecipients(membershipIds: readonly string[]) {
    const ids = new Set(membershipIds);
    if (
      !ids.size ||
      ids.size > 200 ||
      ids.size !== membershipIds.length ||
      membershipIds.some((id) => !iamId.safeParse(id).success)
    )
      invalid();
    return this.post('WECHAT_RECIPIENT', this.path(), { membership_ids: membershipIds }, (data) => {
      const response = delivery.parse(data);
      if (response.app_id !== this.target.appId) invalid();
      const rows = new Map(response.items.map((row) => [row.membership_id, row]));
      if (
        rows.size !== response.items.length ||
        rows.size !== ids.size ||
        membershipIds.some((id) => !rows.has(id))
      )
        throw new WechatIamError('UNAVAILABLE');
      return rows;
    });
  }
}
