import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service';

// PrismaService propagates the transaction to its tenant-scoped delegates.
// Serializable also protects subtree scans against concurrent moves and inserts.
export async function write<T>(
  db: PrismaService,
  work: () => Promise<T>,
  options: { retryP2034Once?: boolean } = {},
): Promise<T> {
  try {
    return await db.$transaction(work, { isolationLevel: 'Serializable', timeout: 15000 });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === 'P2034') {
        // Only opt in for work that can be repeated in full after rollback.
        if (options.retryP2034Once) return write(db, work);
        throw new ConflictException('数据已变化，请刷新后重试');
      }
      if (error.code === 'P2003') throw new ConflictException('数据仍被引用或关联已变更');
    }
    throw error;
  }
}
