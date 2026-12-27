import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { TransferPolicy } from './transfer-policy';
import { requestContext } from '../../common/context/request-context';
import { WebIdentity } from '../organization/organization-admin';
import { MemberDirectory } from '../members/member-directory';
import { StoreAccessService } from '../permissions/store-access.service';

@Injectable()
export class TransferAdmin implements CanActivate {
  constructor(
    private readonly web: WebIdentity,
    private readonly policy: TransferPolicy,
    private readonly access: StoreAccessService,
    private readonly directory: MemberDirectory,
  ) {}

  async canActivate(context: ExecutionContext) {
    await this.web.authenticate(context);
    this.requirePermission();
    return true;
  }

  private requirePermission() {
    const userId = requestContext.requireUser();
    if (!this.policy.allows(requestContext.requireTenant(), userId))
      throw new ForbiddenException('需要企业工作交接权限');
    return userId;
  }

  async operator() {
    const userId = this.requirePermission();
    const { bindings } = await this.access.forProfile();
    const name = bindings[0]?.userNameSnapshot ?? (await this.directory.activeName(userId));
    return { userId, name };
  }
}
