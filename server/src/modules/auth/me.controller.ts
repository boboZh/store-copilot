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
  constructor(
    private readonly profiles: ProfileService,
    private readonly db: PrismaService,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async me(@Req() req: AuthenticatedRequest) {
    const profile = await this.profiles.load(
      req.identity.sub,
      req.identity.tenant_id,
      req.identity.client_type === 'WEB' ? req.identity.client_id : undefined,
    );
    const supervised = new Set(profile.supervised_store_ids);
    const alerts = await this.db.lossAlerts([...supervised], new Date());
    return {
      ...profile,
      stores: profile.stores.map((store) =>
        supervised.has(store.id) ? { ...store, loss_frequency_alert: alerts.has(store.id) } : store,
      ),
    };
  }
}
