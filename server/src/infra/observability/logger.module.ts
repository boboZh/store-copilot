import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LoggerModule } from 'nestjs-pino';
import { requestContext, resolveRequestId } from '../../common/context/request-context';

@Module({
  imports: [
    LoggerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => {
        const nodeEnv = configService.get<string>('app.nodeEnv', 'development');
        const logLevel = configService.get<string>('app.logLevel', 'info');
        const isDev = nodeEnv === 'development';
        const isTest = nodeEnv === 'test';

        return {
          pinoHttp: {
            level: isTest ? 'silent' : logLevel,
            genReqId: (req, res) => {
              const requestId =
                requestContext.getRequestId() || resolveRequestId(req.headers['x-request-id']);
              res.setHeader('x-request-id', requestId);
              return requestId;
            },
            redact: {
              paths: [
                'req.url',
                'req.query',
                'req.headers.referer',
                'res.headers["set-cookie"]',
                'res.headers.location',
                'req.headers["x-session-ref"]',
                'res.headers["x-session-ref"]',
                'req.headers.authorization',
                'req.headers.cookie',
                'req.headers["x-csrf-token"]',
                'res.headers["x-csrf-token"]',
                'req.body.password',
                'req.body.token',
                'req.body.accessToken',
                'req.body.access_token',
                'req.body.openid',
                'req.body.touser',
                'req.body.consent_session_ref',
                'req.body.binding_id',
                'req.body.token_version',
                'req.body.rejected_version',
                'req.body.refreshToken',
                'req.body.phone',
                'req.body.invitation_context',
              ],
              censor: '[REDACTED]',
            },
            customLogLevel: (_req, res, err) => {
              if (err || res.statusCode >= 500) return 'error';
              if (res.statusCode >= 400) return 'warn';
              return 'info';
            },
            transport: isDev
              ? {
                  target: 'pino-pretty',
                  options: {
                    colorize: true,
                    singleLine: true,
                    translateTime: 'SYS:yyyy-mm-dd HH:MM:ss.l',
                    ignore: 'pid,hostname',
                  },
                }
              : undefined,
          },
        };
      },
    }),
  ],
  exports: [LoggerModule],
})
export class AppLoggerModule {}
