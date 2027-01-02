import {
  Logger,
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { FastifyReply, FastifyRequest } from 'fastify';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { requestContext } from '../context/request-context';
import { BusinessException } from '../exceptions/business.exception';
import { isTransactionConflict } from '../exceptions/transaction-conflict';
import { ErrorCode } from '../exceptions/error-code.enum';
import { ApiErrorResponse } from '../types/api-response.type';

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  constructor(
    private readonly configService: ConfigService,
    @InjectPinoLogger(AllExceptionsFilter.name)
    private readonly logger: PinoLogger | Logger,
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const request = ctx.getRequest<FastifyRequest>();
    const reply = ctx.getResponse<FastifyReply>();
    const hideDetails =
      this.configService.get<string>('app.nodeEnv') === 'production' ||
      reply.getHeader('cache-control') === 'no-store';

    const requestId = requestContext.getRequestId() || String(request?.id ?? '');
    const resolved = this.resolveException(exception, hideDetails);

    const logMeta = {
      requestId,
      method: request?.method,
      url: request?.routeOptions?.url,
      statusCode: resolved.httpStatus,
      errorCode: resolved.code,
    };

    if (resolved.httpStatus >= HttpStatus.INTERNAL_SERVER_ERROR) {
      this.logger.error(logMeta, '请求处理失败');
    } else {
      this.logger.warn(logMeta, '请求被拒绝');
    }

    const body: ApiErrorResponse = {
      code: resolved.code,
      message: resolved.message,
      data: null,
      ...(resolved.details !== undefined ? { details: resolved.details } : {}),
      requestId,
      timestamp: new Date().toISOString(),
    };

    const retry = (resolved.details as { retry_after?: number } | undefined)?.retry_after;
    if (typeof retry === 'number' && Number.isSafeInteger(retry))
      reply.header('Retry-After', String(retry));
    void reply.status(resolved.httpStatus).send(body);
  }

  private resolveException(
    exception: unknown,
    hideDetails: boolean,
  ): {
    httpStatus: number;
    code: ErrorCode;
    message: string;
    details?: unknown;
  } {
    if (exception instanceof BusinessException) {
      return {
        httpStatus: exception.getStatus(),
        code: exception.code,
        message: exception.message,
        details: exception.details,
      };
    }

    if (exception instanceof HttpException) {
      const httpStatus = exception.getStatus();
      const response = exception.getResponse();
      const code = this.mapHttpStatusToErrorCode(httpStatus);

      if (typeof response === 'string') {
        return { httpStatus, code, message: response };
      }

      if (typeof response === 'object' && response !== null) {
        const resObj = response as Record<string, unknown>;
        const rawMessage = resObj.message;
        const message = Array.isArray(rawMessage)
          ? String(rawMessage[0] ?? exception.message)
          : typeof rawMessage === 'string'
            ? rawMessage
            : exception.message;
        const details =
          resObj.details ??
          (Array.isArray(rawMessage) ? rawMessage : undefined) ??
          (resObj.error && typeof resObj.error === 'object' ? resObj.error : undefined);

        return {
          httpStatus,
          code: typeof resObj.code === 'number' ? (resObj.code as ErrorCode) : code,
          message,
          details,
        };
      }

      return { httpStatus, code, message: exception.message };
    }

    if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      return this.resolvePrismaError(exception);
    }

    if (exception instanceof Prisma.PrismaClientValidationError) {
      return {
        httpStatus: HttpStatus.BAD_REQUEST,
        code: ErrorCode.DATABASE_ERROR,
        message: hideDetails ? '数据参数格式异常' : exception.message,
      };
    }

    const message =
      !hideDetails && exception instanceof Error ? exception.message : '服务器内部异常，请稍后重试';
    return {
      httpStatus: HttpStatus.INTERNAL_SERVER_ERROR,
      code: ErrorCode.INTERNAL_ERROR,
      message,
    };
  }

  private resolvePrismaError(error: Prisma.PrismaClientKnownRequestError): {
    httpStatus: number;
    code: ErrorCode;
    message: string;
    details?: unknown;
  } {
    if (isTransactionConflict(error)) {
      return {
        httpStatus: HttpStatus.CONFLICT,
        code: ErrorCode.CONFLICT,
        message: '数据已变化，请刷新后重新确认',
        details: { reason: 'REVISION_CONFLICT' },
      };
    }
    switch (error.code) {
      case 'P2002':
        return {
          httpStatus: HttpStatus.CONFLICT,
          code: ErrorCode.CONFLICT,
          message: '数据已存在，请勿重复提交',
        };
      case 'P2025':
        return {
          httpStatus: HttpStatus.NOT_FOUND,
          code: ErrorCode.NOT_FOUND,
          message: '目标记录不存在',
        };
      case 'P2003':
        return {
          httpStatus: HttpStatus.BAD_REQUEST,
          code: ErrorCode.BAD_REQUEST,
          message: '关联数据不存在或已被引用',
        };
      default:
        return {
          httpStatus: HttpStatus.INTERNAL_SERVER_ERROR,
          code: ErrorCode.DATABASE_ERROR,
          message: '数据库操作失败',
        };
    }
  }

  private mapHttpStatusToErrorCode(status: number): ErrorCode {
    switch (status) {
      case HttpStatus.BAD_REQUEST:
        return ErrorCode.BAD_REQUEST;
      case HttpStatus.UNAUTHORIZED:
        return ErrorCode.UNAUTHORIZED;
      case HttpStatus.FORBIDDEN:
        return ErrorCode.FORBIDDEN;
      case HttpStatus.NOT_FOUND:
        return ErrorCode.NOT_FOUND;
      case HttpStatus.CONFLICT:
        return ErrorCode.CONFLICT;
      case HttpStatus.TOO_MANY_REQUESTS:
        return ErrorCode.TOO_MANY_REQUESTS;
      default:
        return status >= 500 ? ErrorCode.INTERNAL_ERROR : ErrorCode.BAD_REQUEST;
    }
  }
}
