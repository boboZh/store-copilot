import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { TagPolicy } from './tag-policy';
import { requestContext } from '../../common/context/request-context';
import { WebIdentity } from '../organization/organization-admin';
import { StoreAccessService } from '../permissions/store-access.service';

@Injectable()
export class TagAdmin implements CanActivate {
  constructor(
    private readonly web: WebIdentity,
    private readonly policy: TagPolicy,
    private readonly access: StoreAccessService,
  ) {}

  async canActivate(context: ExecutionContext) {
    await this.web.authenticate(context);
    const userId = requestContext.requireUser();
    if (!this.policy.allows(requestContext.requireTenant(), userId))
      throw new ForbiddenException('需要标签与规则管理权限');
    await this.access.current();
    return true;
  }
}
