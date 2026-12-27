import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCode } from '../../common/exceptions/error-code.enum';

export function denied(
  reason:
    | 'PERMISSION_DENIED'
    | 'NOT_PRODUCT_ADMIN'
    | 'LOCAL_USER_NOT_AUTHORIZED'
    | 'BUSINESS_CONDITION_DENIED' = 'PERMISSION_DENIED',
): never {
  throw new BusinessException(ErrorCode.FORBIDDEN, '没有该操作权限', 403, { reason });
}
export function outsideScope(): never {
  throw new BusinessException(ErrorCode.STORE_SCOPE_DENIED, '无该门店的操作权限', 403);
}
export function changed(
  reason: 'SESSION_CHANGED' | 'ROLE_CONTEXT_CHANGED' | 'REVISION_CONFLICT' = 'ROLE_CONTEXT_CHANGED',
): never {
  throw new BusinessException(ErrorCode.CONFLICT, '当前上下文已变化，请刷新后重新确认', 409, {
    reason,
  });
}
export function unconfirmed(): never {
  throw new BusinessException(ErrorCode.EXTERNAL_SERVICE_ERROR, '无法确认成员关系，请重试', 503, {
    reason: 'MEMBERSHIP_UNCONFIRMED',
  });
}
