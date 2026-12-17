import { ErrorCode } from '../exceptions/error-code.enum';

export interface ApiResponse<T = unknown> {
  code: ErrorCode;
  message: string;
  data: T;
  requestId: string;
  timestamp: string;
}

export interface ApiErrorResponse {
  code: ErrorCode;
  message: string;
  data: null;
  details?: unknown;
  requestId: string;
  timestamp: string;
}
