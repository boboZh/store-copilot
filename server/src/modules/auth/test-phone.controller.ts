import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Header,
  HttpCode,
  NotFoundException,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiExcludeController } from '@nestjs/swagger';
import { z } from 'zod';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCode } from '../../common/exceptions/error-code.enum';
import {
  BasePlatformClient,
  MockBasePlatformClient,
} from '../../infra/base-platform/base-platform.client';
import { IamService } from './iam.service';
import { RoleSessions } from './role-session';
import { IdentityEntry } from '../permissions/identity-entry';

const selection = z
  .object({
    phone: z.string().regex(/^1\d{10}$/),
    tenant_id: z.string().uuid().optional(),
  })
  .strict();

// Local integration adapter only. Fixture tokens still require a trusted test
// issuer, five current IAM states, and live business membership.
@ApiExcludeController()
@Controller('auth/test-phone')
export class TestPhoneController {
  constructor(
    private readonly config: ConfigService,
    private readonly platform: BasePlatformClient,
    private readonly iam: IamService,
    private readonly profiles: RoleSessions,
  ) {}

  @IdentityEntry()
  @Post()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async login(@Body() body: unknown) {
    if (
      this.config.get('NODE_ENV') === 'production' ||
      !this.config.get('IAM_TEST_PHONE_ENABLED') ||
      !(this.platform instanceof MockBasePlatformClient)
    )
      throw new NotFoundException();
    const input = selection.safeParse(body);
    if (!input.success) throw new BadRequestException();
    const candidates = this.platform.findByPhone(input.data.phone);
    const verified = [];
    for (const candidate of candidates) {
      if (input.data.tenant_id && candidate.tenant_id !== input.data.tenant_id) continue;
      try {
        const id = await this.iam.authenticate(candidate.access_token);
        if (
          id.client_type !== 'WECHAT_MINI' ||
          id.sub !== candidate.account_id ||
          id.tenant_id !== candidate.tenant_id ||
          id.membership_id !== candidate.membership_id ||
          id.membership_version !== candidate.membership_version
        ) {
          throw new ForbiddenException();
        }
        await this.profiles.load(id);
        verified.push({ ...candidate, exp: id.exp });
      } catch (error) {
        if (error instanceof ForbiddenException || error instanceof UnauthorizedException) continue;
        if (error instanceof BusinessException && error.code === ErrorCode.STORE_SCOPE_DENIED)
          continue;
        throw error;
      }
    }
    const now = Math.floor(Date.now() / 1000);
    const available = verified.filter(({ exp }) => exp > now);
    if (!input.data.tenant_id && available.length > 1) {
      return {
        status: 'TENANT_SELECTION_REQUIRED',
        tenants: available.map(({ tenant_id, tenant_name }) => ({ tenant_id, tenant_name })),
      };
    }
    const selected = available[0];
    if (!selected) throw new ForbiddenException('联系管理员添加账号');
    const { access_token, refresh_token } = selected;
    return {
      status: 'SUCCESS',
      access_token,
      refresh_token,
      token_type: 'Bearer',
      expires_in: selected.exp - now,
      tenant_id: selected.tenant_id,
      membership_id: selected.membership_id,
      membership_version: selected.membership_version,
      tenant_fallback: false,
      ...(selected.scope ? { scope: selected.scope } : {}),
    };
  }
}
