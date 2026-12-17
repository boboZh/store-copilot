import { HttpException, HttpStatus } from '@nestjs/common';
import { ErrorCode } from './error-code.enum';

export interface BusinessExceptionPayload {
  code: ErrorCode;
  message: string;
  details?: unknown;
}

export class BusinessException extends HttpException {
  readonly code: ErrorCode;
  readonly details?: unknown;

  constructor(
    code: ErrorCode,
    message: string,
    httpStatus: HttpStatus = HttpStatus.BAD_REQUEST,
    details?: unknown,
  ) {
    const payload: BusinessExceptionPayload = {
      code,
      message,
      ...(details !== undefined ? { details } : {}),
    };
    super(payload, httpStatus);
    this.code = code;
    this.details = details;
  }
}
