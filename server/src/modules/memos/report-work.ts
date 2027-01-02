import { businessAccess } from '../permissions/business-v2';
import { writeWithConsent } from '../notifications/scenes';
import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCode } from '../../common/exceptions/error-code.enum';
import { Prisma } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { isTransactionConflict } from '../../common/exceptions/transaction-conflict';
import { Models, PrismaService } from '../../infra/prisma/prisma.service';
import { storeWhere } from '../../infra/prisma/store-scope';
import { Operation } from '../permissions/catalog';
import { AuthorizationService, rejectStoreAccess } from '../permissions/store-access.service';
import { changed, outsideScope } from '../permissions/authorization-errors';
import { Business, imageId } from '../files/image';

export function revisionConflict(message: string): never {
  throw new BusinessException(ErrorCode.CONFLICT, message, 409, { reason: 'REVISION_CONFLICT' });
}

export function committed(ids: string[]) {
  return { receipt_only: true, committed: true, ids } as const;
}
export async function project<T>(ids: string[], read: () => Promise<T | undefined>) {
  try {
    return (await read()) ?? committed(ids);
  } catch {
    return committed(ids);
  }
}

// M8 owns the proxy and the upload receipt. Never fall back to a raw OSS URL.
export interface ReportImages {
  verify(
    type: Business,
    keys: string[],
    store: string,
    op: Operation,
    resource: string | null,
  ): Promise<void>;
  reference(
    type: Business,
    key: string,
    resource: string,
    thumbnail: boolean,
    log?: boolean,
  ): Promise<{ object_key: string; signed_url: string; expires_at: string }>;
}
@Injectable()
export class Evidence {
  private provider?: ReportImages;
  register(provider: ReportImages) {
    this.provider = provider;
  }
  async verify(
    type: Business,
    keys: string[],
    store: string,
    op: Operation,
    resource: string | null,
  ) {
    if (!keys.length) return;
    for (const key of keys) imageId(type, key);
    if (!this.provider) throw new ServiceUnavailableException('图片核验暂不可用');
    await this.provider.verify(type, keys, store, op, resource);
  }
  async read(type: Business, keys: string[], resource: string, thumbnail = false, log = false) {
    return Promise.all(
      keys.map((key) => {
        if (!this.provider) throw new ServiceUnavailableException('图片读取暂不可用');
        return this.provider.reference(type, key, resource, thumbnail, log);
      }),
    );
  }
}

@Injectable()
export class ReportWork {
  constructor(
    private readonly db: PrismaService,
    private readonly auth: AuthorizationService,
  ) {}
  async stores(tx: Models, op: Operation, ids: readonly string[]) {
    const plan = await this.auth.scope(tx, requestContext.requireSubject(), op);
    const unique = [...new Set(ids)];
    if (!unique.length) outsideScope();
    const rows = plan.replica
      ? await this.db.replicaStores(unique, plan)
      : await tx.store.findMany({
          where: { AND: [storeWhere(plan), { id: { in: unique } }] },
        });
    if (rows.length !== unique.length) return rejectStoreAccess(tx, unique);
    return rows;
  }
  async store(tx: Models, op: Operation, id: string) {
    const [store] = await this.stores(tx, op, [id]);
    return store;
  }
  async write<T>(
    op: Operation,
    storeId: string,
    related: string[],
    work: (tx: Models, store: Awaited<ReturnType<ReportWork['store']>>, name: string) => Promise<T>,
    additionalStores: string[] = [],
  ) {
    const a = requestContext.requireSubject();
    const ids = [...new Set([storeId, ...additionalStores])].sort();
    if (a.platform) {
      await a.platform.enter(op);
      await a.platform.write(op, ids, op === 'memo.handover.ack' ? ['memo.handover.read'] : []);
    }
    try {
      return await writeWithConsent(
        this.db,
        async (tx) => {
          await this.db.lockTenantAuthz('share');
          if ((await this.db.lockRoleSession(a.clientId, a.sessionRef)) !== a.membershipId)
            changed('SESSION_CHANGED');
          await this.db.lockProfiles([a.membershipId, ...related]);
          const stores = await this.stores(tx, op, ids);
          const store = stores.find((s) => s.id === storeId);
          if (!store) outsideScope();
          const actor = await tx.businessProfile.findFirstOrThrow({
            where: { membershipId: a.membershipId },
          });
          for (const id of ids) {
            const lock = businessAccess()
              ? await businessAccess()!.db.lockBusinessStore(id)
              : await tx.store.updateMany({
                  where: { id, status: 'ACTIVE' },
                  data: { status: 'ACTIVE' },
                });
            if (!lock.count) outsideScope();
          }
          return work(tx, store, actor.nameSnapshot);
        },
        { isolationLevel: 'Serializable' },
      );
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && isTransactionConflict(e))
        revisionConflict('记录已更改，请刷新');
      throw e;
    }
  }
}
