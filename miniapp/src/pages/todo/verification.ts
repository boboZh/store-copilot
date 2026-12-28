import type { Action, Receipt } from '@/api/report';
import { RequestError } from '@/types/api';
import { http } from '@/utils/request';

export type Decision =
  | {
      operation: 'submit-verify' | 'submit-prep' | 'complete';
      body: { content_text: string; image_urls: string[] };
    }
  | { operation: 'approve' | 'reject' | 'close'; body: { content_text: string } };

export async function sendDecision(id: string, decision: Decision) {
  try {
    return await http.post<Action | Receipt>(
      '/actions/' + id + '/' + decision.operation,
      decision.body,
      {
        silentError: true,
      },
    );
  } catch (e) {
    // Use the same mandatory reread as a lost receipt before allowing another decision.
    if (e instanceof RequestError && e.statusCode === 409)
      throw new Error('待办状态已变化，请核对记录');
    throw e;
  }
}
