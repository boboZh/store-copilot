import { HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { z } from 'zod';
import { ConfigService } from '@nestjs/config';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCode } from '../../common/exceptions/error-code.enum';

export interface AuthStateQuery {
  accountId: string;
  tenantId: string;
  productCode: string;
  sid: string;
}

export function unavailable() {
  return new BusinessException(
    ErrorCode.EXTERNAL_SERVICE_ERROR,
    '授权状态暂不可用',
    HttpStatus.SERVICE_UNAVAILABLE,
    { reason: 'AUTH_STATE_UNAVAILABLE' },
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

  async recover(query: AuthStateQuery): Promise<unknown> {
    const token = this.config.get<string>('IAM_INTERNAL_TOKEN');
    if (!token) throw unavailable();
    const response = await fetch(
      this.config.getOrThrow<string>('BASE_PLATFORM_URL') + '/internal/iam/auth-state',
      {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(this.config.getOrThrow<number>('IAM_TIMEOUT_MS')),
        headers: { 'Content-Type': 'application/json', 'X-Internal-Service-Token': token },
        body: JSON.stringify(query),
      },
    ).catch(() => {
      throw unavailable();
    });
    if (response.status === 404) throw new UnauthorizedException();
    if (response.status !== 200) throw unavailable();
    return response.json().catch(() => {
      throw unavailable();
    });
  }
}

const fixture = z.object({
  phone: z.string().regex(/^1\d{10}$/),
  account_id: z.string().uuid(),
  tenant_id: z.string().uuid(),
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
    return JSON.stringify([query.accountId, query.tenantId, query.productCode, query.sid]);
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
