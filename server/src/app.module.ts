import { TagAdmin } from './modules/tags/tag-admin';
import { TagsController } from './modules/tags/tags.controller';
import { TagsService } from './modules/tags/tags.service';
import { TagRelationsService } from './modules/tags/tag-relations.service';
import { RulesController, TenantRulesService } from './modules/tenant-rules/rules';
import { OrganizationController } from './modules/organization/organization.controller';
import { OrganizationService } from './modules/organization/organization.service';
import { MembersController } from './modules/members/members.controller';
import { MembersService } from './modules/members/members.service';
import { RolesController } from './modules/roles/roles.controller';
import { RolesService } from './modules/roles/roles.service';
import { BffClient } from './modules/auth/bff-client';
import { BffController, BrowserGuard } from './modules/auth/bff.controller';
import { BffSession } from './modules/auth/bff-session';
import { TenantSwitchService } from './modules/auth/tenant-switch.service';
import { MeController, IamGuard } from './modules/auth/me.controller';
import { TestPhoneController } from './modules/auth/test-phone.controller';
import { RoleSessions } from './modules/auth/role-session';
import { IamService } from './modules/auth/iam.service';
import { ProfileService } from './modules/auth/profile.service';
import { WebIdentity } from './modules/organization/organization-admin';
import { MemberDirectory } from './modules/members/member-directory';
import { ConfigService } from '@nestjs/config';
import { IamCache } from './infra/base-platform/iam-cache';
import {
  BasePlatformClient,
  MockBasePlatformClient,
  HttpBasePlatformClient,
} from './infra/base-platform/base-platform.client';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { TransformResponseInterceptor } from './common/interceptors/transform-response.interceptor';
import { createAppValidationPipe } from './common/pipes/app-validation.pipe';
import { appConfig, databaseConfig, redisConfig, validateEnv } from './config';
import { AppLoggerModule } from './infra/observability/logger.module';
import { PrismaModule } from './infra/prisma/prisma.module';
import { RedisModule } from './infra/redis/redis.module';
import { HealthModule } from './modules/health/health.module';

import { AuthorizationService } from './modules/permissions/store-access.service';
import { OperationGuard } from './modules/permissions/operation.guard';
import { ProtectedTransactions } from './modules/organization/write-transaction';

// M3-S01: register business routes only as their dependency closure is restored.
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      expandVariables: true,
      envFilePath: ['.env.local', '.env'],
      validate: validateEnv,
      load: [appConfig, databaseConfig, redisConfig],
    }),
    AppLoggerModule,
    PrismaModule,
    RedisModule,
    HealthModule,
  ],
  controllers: [
    TagsController,
    RulesController,
    OrganizationController,
    MembersController,
    RolesController,
    BffController,
    MeController,
    ...(process.env.NODE_ENV === 'production' ? [] : [TestPhoneController]),
  ],
  providers: [
    TagAdmin,
    TagsService,
    TagRelationsService,
    TenantRulesService,
    OrganizationService,
    MembersService,
    RolesService,
    IamCache,
    IamService,
    MemberDirectory,
    ProfileService,
    RoleSessions,
    BffClient,
    BffSession,
    TenantSwitchService,
    BrowserGuard,
    WebIdentity,
    IamGuard,
    {
      provide: BasePlatformClient,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        config.get('BASE_PLATFORM_MODE') === 'mock' && config.get('NODE_ENV') !== 'production'
          ? new MockBasePlatformClient(config.get('IAM_TEST_PHONE_FIXTURES'))
          : new HttpBasePlatformClient(config),
    },
    AuthorizationService,
    ProtectedTransactions,
    { provide: APP_GUARD, useClass: OperationGuard },
    {
      provide: APP_PIPE,
      useFactory: createAppValidationPipe,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: TransformResponseInterceptor,
    },
    {
      provide: APP_FILTER,
      useClass: AllExceptionsFilter,
    },
  ],
  exports: [AuthorizationService, ProtectedTransactions],
})
export class AppModule {}
