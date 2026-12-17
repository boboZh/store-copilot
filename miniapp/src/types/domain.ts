/** PRD 5.4 固定枚举，与 server/prisma/schema.prisma 保持一致 */

export type UserRole = 'STAFF' | 'MANAGER' | 'SUPERVISOR' | 'DIRECTOR';

export type StoreLifecycleStage = 'PREPARING' | 'RAMP_UP' | 'REGULAR';

export type RiskLevel = 'FOOD_SAFETY_REDLINE' | 'NORMAL_ISSUE' | 'NEUTRAL' | 'POSITIVE';

export type InspectMode = 'ONSITE' | 'REMOTE';

export type ActionItemType = 'COMPLIANCE_FIX' | 'ACTION_PLAN' | 'SOP_SUGGESTION' | 'NEW_STORE_PREP';

export type ActionItemStatus = 'TODO' | 'IN_PROGRESS_OR_VERIFY' | 'DONE' | 'CLOSED';

export interface StoreBinding {
  storeId: string;
  storeName: string;
  lifecycleStage: StoreLifecycleStage;
  role: UserRole;
  isPrimaryManager?: boolean;
}

export interface UserProfile {
  userId: string;
  tenantId: string;
  name: string;
  phone?: string;
  roles: UserRole[];
  stores: StoreBinding[];
}

export const STORE_LIFECYCLE_LABEL: Record<StoreLifecycleStage, string> = {
  PREPARING: '筹备期',
  RAMP_UP: '开业爬坡期',
  REGULAR: '常规运营期',
};
