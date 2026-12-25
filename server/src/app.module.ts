import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { TransformResponseInterceptor } from './common/interceptors/transform-response.interceptor';
import { createAppValidationPipe } from './common/pipes/app-validation.pipe';
import { appConfig, databaseConfig, redisConfig, validateEnv } from './config';
import { AppLoggerModule } from './infra/observability/logger.module';
import { PrismaModule } from './infra/prisma/prisma.module';
import { RedisModule } from './infra/redis/redis.module';
import { AiModule } from './modules/ai/ai.module';
import { HealthModule } from './modules/health/health.module';

import {
  BasePlatformClient,
  HttpBasePlatformClient,
  MockBasePlatformClient,
} from './infra/base-platform/base-platform.client';
import { IamCache } from './infra/base-platform/iam-cache';
import { TenantSwitchService } from './modules/auth/tenant-switch.service';
import { TestPhoneController } from './modules/auth/test-phone.controller';
import { IamService } from './modules/auth/iam.service';
import { StoreAccessService } from './modules/permissions/store-access.service';
import { ProfileService } from './modules/auth/profile.service';
import { IamGuard, MeController } from './modules/auth/me.controller';
import { BffController, BrowserGuard } from './modules/auth/bff.controller';
import { BffClient } from './modules/auth/bff-client';
import { BffSession } from './modules/auth/bff-session';

import { OrganizationController } from './modules/organization/organization.controller';
import { OrganizationService } from './modules/organization/organization.service';
import { OrganizationPolicy } from './modules/organization/organization-policy';
import { OrganizationAdmin, WebIdentity } from './modules/organization/organization-admin';
import { MembersController } from './modules/members/members.controller';
import { MembersService } from './modules/members/members.service';
import { MemberDirectory } from './modules/members/member-directory';

import { TagsController } from './modules/tags/tags.controller';
import { TagsService } from './modules/tags/tags.service';
import { TagRelationsService } from './modules/tags/tag-relations.service';
import { TagPolicy } from './modules/tags/tag-policy';
import { TagAdmin } from './modules/tags/tag-admin';
import { RulesController, TenantRulesService } from './modules/tenant-rules/rules';
import { TransfersController } from './modules/transfers/transfers.controller';
import { TransfersService } from './modules/transfers/transfers.service';
import { TransferPeople } from './modules/transfers/transfer-people.service';
import { TransferPolicy } from './modules/transfers/transfer-policy';
import { TransferAdmin } from './modules/transfers/transfer-admin';

import { FilesController } from './modules/files/files.controller';
import { OssService } from './modules/files/oss.service';
import { FilesService } from './modules/files/files.service';
import { InspectionsController } from './modules/inspections/inspections.controller';
import { InspectionsService } from './modules/inspections/inspections.service';
import { InspectionAccess } from './modules/inspections/inspection-access';
import { InspectionConfirmation } from './modules/inspections/inspection-confirmation';
import { InspectionEditor } from './modules/inspections/inspection-editor';
import { InspectionReader } from './modules/inspections/inspection-reader';
import { MemosController } from './modules/memos/memos.controller';
import { MemosService } from './modules/memos/memos.service';
import { MemoReader } from './modules/memos/memo-reader';
import { MemoActions } from './modules/memos/memo-actions';
import { ActionsController } from './modules/actions/actions.controller';
import { SopFiles } from './modules/sop/export';
import { SopController } from './modules/sop/sop.controller';
import { NotificationsController } from './modules/notifications/notifications.controller';
import { ActionsService } from './modules/actions/actions.service';
import { ActionReader } from './modules/actions/action-reader';
import { MemoWriter } from './modules/memos/memo-writer';

@Module({
  controllers: [
    BffController,
    MeController,
    FilesController,
    MemosController,
    ActionsController,
    SopController,
    NotificationsController,
    InspectionsController,
    TestPhoneController,
    OrganizationController,
    MembersController,
    TagsController,
    RulesController,
    TransfersController,
  ],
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
    AiModule,
  ],
  providers: [
    OssService,
    FilesService,
    MemosService,
    InspectionsService,
    InspectionAccess,
    InspectionEditor,
    InspectionConfirmation,
    InspectionReader,
    MemoReader,
    MemoWriter,
    MemoActions,
    ActionReader,
    ActionsService,
    SopFiles,
    OrganizationService,
    OrganizationPolicy,
    OrganizationAdmin,
    WebIdentity,
    TagAdmin,
    TagPolicy,
    TagsService,
    TagRelationsService,
    TenantRulesService,
    TransfersService,
    TransferPeople,
    TransferAdmin,
    TransferPolicy,
    MembersService,
    MemberDirectory,
    TenantSwitchService,
    IamCache,
    IamService,
    IamGuard,
    StoreAccessService,
    ProfileService,
    {
      provide: BasePlatformClient,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        config.get('BASE_PLATFORM_MODE') === 'http'
          ? new HttpBasePlatformClient(config)
          : new MockBasePlatformClient(
              config.get('IAM_TEST_PHONE_ENABLED')
                ? config.get<string>('IAM_TEST_PHONE_FIXTURES')
                : undefined,
            ),
    },
    BffClient,
    BffSession,
    BrowserGuard,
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
})
export class AppModule {}
