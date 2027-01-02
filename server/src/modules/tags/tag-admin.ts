import { Injectable } from '@nestjs/common';
import { requestContext } from '../../common/context/request-context';
import { ProtectedTransactions } from '../organization/write-transaction';
import { AuthorizationService } from '../permissions/store-access.service';

type Action = 'tag.create' | 'tag.update' | 'tag.status' | 'keyword.promote' | 'rule.update';

// Tenant configuration has its own row locks. Take them only inside the
// authenticated write transaction, after checking all requested actions.
@Injectable()
export class TagAdmin {
  constructor(
    private readonly transactions: ProtectedTransactions,
    private readonly authorization: AuthorizationService,
  ) {}

  read<T>(op: 'tag.read' | 'rule.read' | 'keyword.read', work: () => Promise<T>) {
    return this.transactions.readScope(op, work);
  }

  async write<T>(
    op: Action,
    resourceId: string,
    additional: 'tag.create' | 'tag.status' | undefined,
    work: () => Promise<{ id: string; value: T }>,
  ) {
    const actor = requestContext.requireSubject();
    if (op === 'keyword.promote')
      await this.transactions.checkEntry('tag.create', 'POST', resourceId);
    let result: T | undefined;
    const saved = await this.transactions.write(
      { op, tenantResourceId: resourceId, target: { kind: 'tenant', id: actor.tenantId } },
      async (tx) => {
        if (additional) await this.authorization.scope(tx, actor, additional);
        const { id, value } = await work();
        const permissionCode = op === 'rule.update' ? 'rule.read' : 'tag.read';
        if (
          actor.platform
            ? (await actor.platform.current())(permissionCode)
            : await tx.rolePermission.count({ where: { roleId: actor.roleId, permissionCode } })
        )
          result = value;
        return { id, count: 1 };
      },
    );
    return result ?? { receipt_only: true, ids: [saved.id], committed: true };
  }
}
