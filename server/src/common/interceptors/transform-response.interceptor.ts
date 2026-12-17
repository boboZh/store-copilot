import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { FastifyRequest } from 'fastify';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { requestContext } from '../context/request-context';
import { SKIP_RESPONSE_WRAP_KEY } from '../decorators/skip-response-wrap.decorator';
import { ErrorCode } from '../exceptions/error-code.enum';
import { ApiResponse } from '../types/api-response.type';

@Injectable()
export class TransformResponseInterceptor<T> implements NestInterceptor<T, ApiResponse<T> | T> {
  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler<T>): Observable<ApiResponse<T> | T> {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    const skipWrap = this.reflector.getAllAndOverride<boolean>(SKIP_RESPONSE_WRAP_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (skipWrap) {
      return next.handle();
    }

    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const requestId = requestContext.getRequestId() || String(request.id ?? '');

    return next.handle().pipe(
      map((data) => ({
        code: ErrorCode.SUCCESS,
        message: 'OK',
        data: (data === undefined ? null : data) as T,
        requestId,
        timestamp: new Date().toISOString(),
      })),
    );
  }
}
