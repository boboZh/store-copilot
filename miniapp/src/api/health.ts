import { http } from '@/utils/request';

export interface HealthLiveResult {
  status: string;
  uptimeSeconds: number;
  timestamp: string;
}

export function fetchHealthLive() {
  return http.get<HealthLiveResult>('/health/live', undefined, {
    skipAuth: true,
    silentError: true,
  });
}
