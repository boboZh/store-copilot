import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import { IamService } from './modules/auth/iam.service';
import { StoreAccessService } from './modules/permissions/store-access.service';
import { registerVoiceGateway, voiceConfig } from './modules/voice/voice-gateway';
import { registerVoicePoc } from './modules/voice-poc/voice-poc';
import { requestContext, resolveRequestId } from './common/context/request-context';

async function bootstrap(): Promise<void> {
  const fastifyAdapter = new FastifyAdapter({
    trustProxy: true,
    genReqId: (req: IncomingMessage) => resolveRequestId(req.headers['x-request-id']),
  });

  const app = await NestFactory.create<NestFastifyApplication>(AppModule, fastifyAdapter, {
    bufferLogs: true,
  });

  const logger = app.get(Logger);
  app.useLogger(logger);

  const configService = app.get(ConfigService);
  const host = configService.get<string>('app.host', '0.0.0.0');
  const port = configService.get<number>('app.port', 3000);
  const apiPrefix = configService.get<string>('app.apiPrefix', 'api/v1');
  const corsOrigins = configService.get<boolean | string[]>('app.corsOrigins', true);
  const swaggerEnabled = configService.get<boolean>('app.swaggerEnabled', true);

  // Bind AsyncLocalStorage request context for every incoming Fastify request
  const fastifyInstance = app.getHttpAdapter().getInstance();
  fastifyInstance.addHook('onRequest', (req, reply, done) => {
    const requestId = String(req.id || randomUUID());
    // Share Fastify's generated ID with pino-http on the raw request.
    Object.assign(req.raw, { id: requestId });
    reply.header('x-request-id', requestId);
    requestContext.run({ requestId }, done);
  });

  await app.register(helmet, {
    contentSecurityPolicy: swaggerEnabled ? false : undefined,
  });

  await app.register(cors, {
    origin: corsOrigins,
    credentials: true,
  });

  await registerVoiceGateway(fastifyInstance, {
    path: '/' + apiPrefix + '/voice/stream',
    iam: app.get(IamService),
    access: app.get(StoreAccessService),
    ...voiceConfig(configService),
  });

  if (configService.get<boolean>('VOICE_POC_ENABLED')) {
    if (configService.get<string>('NODE_ENV') === 'production') {
      throw new Error('Voice POC must not be enabled in production');
    }
    await registerVoicePoc(fastifyInstance, {
      token: configService.getOrThrow<string>('VOICE_POC_TOKEN'),
      apiKey: configService.getOrThrow<string>('ASR_API_KEY'),
      upstreamUrl: configService.getOrThrow<string>('DASHSCOPE_WS_URL'),
      major: {
        model: configService.getOrThrow<string>('ASR_MODEL_MAJOR'),
        vocabularyId: configService.getOrThrow<string>('MAJOR_VOCABULARY_ID'),
      },
      backup: {
        model: configService.getOrThrow<string>('ASR_MODEL_FALLBACK'),
        vocabularyId: configService.getOrThrow<string>('FALLBACK_VOCABULARY_ID'),
      },
    });
  }

  app.setGlobalPrefix(apiPrefix);
  app.enableShutdownHooks();

  if (swaggerEnabled) {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('Store Copilot API')
      .setDescription('门店智能填报与督导协同系统核心服务端 API')
      .setVersion('0.1.0')
      .addBearerAuth()
      .build();
    const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup(`${apiPrefix}/docs`, app, document, {
      swaggerOptions: { persistAuthorization: true },
    });
  }

  await app.listen(port, host);
  logger.log(`Store Copilot server listening at http://${host}:${port}/${apiPrefix}`);
}

void bootstrap();
