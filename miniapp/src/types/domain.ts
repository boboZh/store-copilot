/** PRD 5.4 固定枚举，与 server/prisma/schema.prisma 保持一致 */

export type UserRole = 'PART_TIME' | 'STAFF' | 'MANAGER' | 'SUPERVISOR' | 'DIRECTOR';

export type StoreLifecycleStage = 'PREPARING' | 'RAMP_UP' | 'REGULAR';

export type RiskLevel = 'FOOD_SAFETY_REDLINE' | 'NORMAL_ISSUE' | 'NEUTRAL' | 'POSITIVE';

export type InspectMode = 'ONSITE' | 'REMOTE';

export type ActionItemType = 'COMPLIANCE_FIX' | 'ACTION_PLAN' | 'SOP_SUGGESTION' | 'NEW_STORE_PREP';

export type ActionItemStatus = 'TODO' | 'IN_PROGRESS_OR_VERIFY' | 'DONE' | 'CLOSED';

export interface StoreBinding {
  storeId: string;
  storeName: string;
  lifecycleStage: StoreLifecycleStage;
  storeCode: string;
  lossFrequencyAlert?: boolean;
  roles: UserRole[];
}

export interface UserProfile {
  sessionRef: string;
  clientId: string;
  userId: string;
  tenantId: string;
  name: string;
  supervisedStoreIds: string[];
  stores: StoreBinding[];
}

export const ROLE_LABEL: Record<UserRole, string> = {
  PART_TIME: '兼职',
  STAFF: '店员',
  MANAGER: '店长',
  SUPERVISOR: '督导',
  DIRECTOR: '执行总监',
};

export const STORE_LIFECYCLE_LABEL: Record<StoreLifecycleStage, string> = {
  PREPARING: '筹备期',
  RAMP_UP: '开业爬坡期',
  REGULAR: '常规运营期',
};
