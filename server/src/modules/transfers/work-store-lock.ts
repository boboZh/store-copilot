import { businessAccess } from '../permissions/business-v2';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { stale } from './transfer-inputs';

// All writers changing a store's open-work set must take this row lock inside
// their transaction before reading that set. Rewriting the same status holds a
// PostgreSQL write lock until commit without exposing raw SQL to business code.
export async function lockWorkStore(db: PrismaService, storeId: string) {
  if (!db.inTransaction) throw new Error('门店锁必须在事务内获取');
  const locked = businessAccess()
    ? await businessAccess()!.db.lockBusinessStore(storeId)
    : await db.store.updateMany({
        where: { id: storeId, status: 'ACTIVE' },
        data: { status: 'ACTIVE' },
      });
  if (locked.count !== 1) stale();
}
