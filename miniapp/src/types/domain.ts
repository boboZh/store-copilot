export type StoreLifecycleStage = 'PREPARING' | 'RAMP_UP' | 'REGULAR';

export type RiskLevel = 'FOOD_SAFETY_REDLINE' | 'NORMAL_ISSUE' | 'NEUTRAL' | 'POSITIVE';

export type InspectMode = 'ONSITE' | 'REMOTE';

export type ActionItemType = 'COMPLIANCE_FIX' | 'ACTION_PLAN' | 'SOP_SUGGESTION' | 'NEW_STORE_PREP';

export type ActionItemStatus = 'TODO' | 'IN_PROGRESS_OR_VERIFY' | 'DONE' | 'CLOSED';

export interface StoreBinding {
  storeId: string;
  storeName: string;
  lifecycleStage?: StoreLifecycleStage;
  storeCode: string;
  lossFrequencyAlert?: boolean;
  regionId: string;
}

export interface RoleChoice {
  id: string;
  name: string;
  kind?: 'CUSTOM' | 'PRESET';
}
export interface UserProfile {
  sessionRef: string;
  clientId: string;
  userId: string;
  membershipId: string;
  tenantId: string;
  name: string;
  platform?: import('../../../shared/platform-v2').Summary;
  choices?: import('../../../shared/platform-v2').Choice[];
  access: import('../../../shared/platform-v2').Summary['access'] | 'AUTHORIZED';
  contextVersion: string;
  roles: RoleChoice[];
  currentRoleId: string | null;
  grantId: string | null;
  tenantScope: boolean;
  regionIds: string[];
  permissions: string[];
  stores: StoreBinding[];
}

export const STORE_LIFECYCLE_LABEL: Record<StoreLifecycleStage, string> = {
  PREPARING: '筹备期',
  RAMP_UP: '开业爬坡期',
  REGULAR: '常规运营期',
};
