import { Prisma } from '@prisma/client';

// Prisma wraps serialization failures and deadlocks from fixed SQL locks in P2010.
export function isTransactionConflict(error: Prisma.PrismaClientKnownRequestError) {
  return (
    error.code === 'P2034' ||
    (error.code === 'P2010' && (error.meta?.code === '40001' || error.meta?.code === '40P01'))
  );
}
