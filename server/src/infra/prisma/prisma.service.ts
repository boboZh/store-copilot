import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);
  private readonly connectOnBoot: boolean;

  constructor(configService: ConfigService) {
    const nodeEnv = configService.get<string>('app.nodeEnv', 'development');
    const url = configService.get<string>('database.url');

    super({
      datasources: url ? { db: { url } } : undefined,
      log: nodeEnv === 'development' ? ['warn', 'error'] : ['error'],
    });

    this.connectOnBoot = configService.get<boolean>('database.connectOnBoot', true);
  }

  async onModuleInit(): Promise<void> {
    if (!this.connectOnBoot) {
      this.logger.log('Skipping eager PostgreSQL connection (DB_CONNECT_ON_BOOT=false)');
      return;
    }

    await this.$connect();
    this.logger.log('PostgreSQL connected via Prisma');
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
    this.logger.log('PostgreSQL disconnected');
  }

  async ping(): Promise<boolean> {
    await this.$queryRaw`SELECT 1`;
    return true;
  }
}
