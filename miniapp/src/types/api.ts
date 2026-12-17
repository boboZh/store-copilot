export enum ErrorCode {
  SUCCESS = 0,
  BAD_REQUEST = 10000,
  VALIDATION_FAILED = 10001,
  UNAUTHORIZED = 10002,
  FORBIDDEN = 10003,
  NOT_FOUND = 10004,
  CONFLICT = 10005,
  TOO_MANY_REQUESTS = 10006,
  TENANT_REQUIRED = 10007,
  INTERNAL_ERROR = 50000,
}

export interface ApiResponse<T = unknown> {
  code: number;
  message: string;
  data: T;
  details?: unknown;
  requestId: string;
  timestamp: string;
}

export class RequestError extends Error {
  readonly code: number | string;
  readonly statusCode: number;
  readonly requestId: string;
  readonly details?: unknown;

  constructor(params: {
    message: string;
    code: number | string;
    statusCode: number;
    requestId?: string;
    details?: unknown;
  }) {
    super(params.message);
    this.name = 'RequestError';
    this.code = params.code;
    this.statusCode = params.statusCode;
    this.requestId = params.requestId ?? '';
    this.details = params.details;
  }
}
