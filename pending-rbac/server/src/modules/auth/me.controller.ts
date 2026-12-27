import { createHash } from 'node:crypto';
import {
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  Header,
  Injectable,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { ProfileService } from './profile.service';
import { IamService } from './iam.service';

type AuthenticatedRequest = FastifyRequest & {
  identity: Awaited<ReturnType<IamService['authenticate']>>;
};

@Injectable()
export class IamGuard implements CanActivate {
  constructor(private readonly iam: IamService) {}

  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const bearer = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? '');
    if (!bearer) throw new UnauthorizedException();
    const identity = await this.iam.authenticate(bearer[1]);
    req.identity = identity;
    requestContext.setUser(identity.sub, identity.tenant_id);
    return true;
  }
}

@Controller('me')
@ApiBearerAuth()
@UseGuards(IamGuard)
export class MeController {
  // Only remember successful provisioning. Every request still passes IamGuard
  // and reads current local permissions. Eviction only costs another lookup.
  private readonly provisioned = new Map<string, number>();
  private readonly provisioning = new Map<string, Promise<void>>();

  constructor(
    private readonly profiles: ProfileService,
    private readonly db: PrismaService,
  ) {}

  private async provisionMini(identity: AuthenticatedRequest['identity']) {
    const { sub, tenant_id, client_id, sid, membership_version, exp } = identity;
    const key = JSON.stringify([tenant_id, sub, client_id, sid, membership_version]);
    if ((this.provisioned.get(key) ?? 0) > Date.now()) return;
    const ongoing = this.provisioning.get(key);
    if (ongoing) return ongoing;

    const work = this.profiles.provision(sub, tenant_id);
    this.provisioning.set(key, work);
    try {
      await work;
      this.provisioned.delete(key);
      if (this.provisioned.size >= 4096) {
        const oldest = this.provisioned.keys().next();
        if (!oldest.done) this.provisioned.delete(oldest.value);
      }
      this.provisioned.set(key, exp * 1000);
    } finally {
      this.provisioning.delete(key);
    }
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  async me(@Req() req: AuthenticatedRequest) {
    // BFF login and tenant switches already check for new invitation grants.
    // A subsequent Web permission read must not depend on directory availability.
    const { sub, tenant_id, client_type } = req.identity;
    if (client_type === 'WECHAT_MINI') {
      await this.provisionMini(req.identity);
    } else {
      const existingWebProfile = await this.db.businessProfile.findFirst({
        where: { tenantId: tenant_id, accountId: sub },
        select: { accountId: true },
      });
      if (!existingWebProfile) await this.profiles.provision(sub, tenant_id);
    }
    const profile = await this.profiles.load(
      req.identity.sub,
      req.identity.tenant_id,
      req.identity.client_type === 'WEB' ? req.identity.client_id : undefined,
    );
    const supervised = new Set(profile.supervised_store_ids);
    const alerts = supervised.size
      ? await this.db.lossAlerts([...supervised], new Date())
      : new Set<string>();
    return {
      ...profile,
      session_ref: createHash('sha256').update(req.identity.sid).digest('hex'),
      client_id: req.identity.client_id,
      stores: profile.stores.map((store) =>
        supervised.has(store.id) ? { ...store, loss_frequency_alert: alerts.has(store.id) } : store,
      ),
    };
  }
}
