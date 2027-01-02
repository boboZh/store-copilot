import { DispatchPublisher } from './modules/notifications/notification-queue';
import { SubscriptionsController } from './modules/notifications/subscriptions.controller';
import { NotificationsController } from './modules/notifications/notifications.controller';
import { VoiceAccess } from './modules/voice/voice-gateway';
import { FilesController } from './modules/files/files.controller';
import { FilesService } from './modules/files/files.service';
import { OssService } from './modules/files/oss.service';
import { AiModule } from './modules/ai/ai.module';
import { SopController } from './modules/sop/sop.controller';
import { SopFiles, SopExports } from './modules/sop/export';
import { Promotion } from './modules/sop/promotion';
import { DeparturesController } from './modules/departures/departures.controller';
import { DeparturesService } from './modules/departures/departures.service';
import {
  LegacyWorkController,
  TransfersController,
} from './modules/transfers/transfers.controller';
import { TransfersService } from './modules/transfers/transfers.service';
import { TransferPeople } from './modules/transfers/transfer-people.service';
import { ActionPlan } from './modules/actions/action-plan';
import { Assignees } from './modules/actions/assignees';
import { ResponsibilityChanges } from './modules/actions/responsibility-changes';
import { ActionsService } from './modules/actions/actions.service';
import { ActionReader } from './modules/actions/action-reader';
import { ActionsController } from './modules/actions/actions.controller';
import { InspectionWriter } from './modules/inspections/inspection-writer';
import { InspectionEditor } from './modules/inspections/inspection-editor';
import { InspectionConfirmation } from './modules/inspections/inspection-confirmation';
import { InspectionAccess } from './modules/inspections/inspection-access';
import { InspectionReader } from './modules/inspections/inspection-reader';
import { InspectionsService } from './modules/inspections/inspections.service';
import { InspectionsController } from './modules/inspections/inspections.controller';
import { ReportWork, Evidence } from './modules/memos/report-work';
import { MemoPeople } from './modules/memos/memo-people';
import { MemoWriter } from './modules/memos/memo-writer';
import { MemoActions } from './modules/memos/memo-actions';
import { MemoReader } from './modules/memos/memo-reader';
import { MemosService } from './modules/memos/memos.service';
import { MemosController } from './modules/memos/memos.controller';
import { Confirmations, ConfirmationController } from './modules/actions/confirmations';
import { StoreDefaults, StoreDefaultsController } from './modules/organization/defaults';
import { VerifiedPeople } from './modules/permissions/verified-people';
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
import { CloseContextController, MeController, IamGuard } from './modules/auth/me.controller';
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
import { appConfig, databaseConfig, redisConfig, legacyEnv } from './config';
import { AppLoggerModule } from './infra/observability/logger.module';
import { PrismaModule } from './infra/prisma/prisma.module';
import { RedisModule } from './infra/redis/redis.module';
import { HealthModule } from './modules/health/health.module';

import { AuthorizationService } from './modules/permissions/store-access.service';
import { OperationGuard } from './modules/permissions/operation.guard';
import { ProtectedTransactions } from './modules/organization/write-transaction';

@Module({
  imports: [
    AiModule,
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      expandVariables: true,
      envFilePath: ['.env.local', '.env'],
      validate: legacyEnv,
      load: [appConfig, databaseConfig, redisConfig],
    }),
    AppLoggerModule,
    PrismaModule,
    RedisModule,
    HealthModule,
  ],
  controllers: [
    LegacyWorkController,
    CloseContextController,
    NotificationsController,
    SubscriptionsController,
    FilesController,
    SopController,
    DeparturesController,
    TransfersController,
    InspectionsController,
    ActionsController,
    MemosController,
    TagsController,
    RulesController,
    ConfirmationController,
    StoreDefaultsController,
    OrganizationController,
    MembersController,
    RolesController,
    BffController,
    MeController,
    ...(process.env.NODE_ENV === 'production' ? [] : [TestPhoneController]),
  ],
  providers: [
    FilesService,
    OssService,
    VoiceAccess,
    SopFiles,
    SopExports,
    Promotion,
    InspectionWriter,
    InspectionEditor,
    InspectionConfirmation,
    InspectionAccess,
    InspectionReader,
    InspectionsService,
    ReportWork,
    Evidence,
    MemoPeople,
    MemoWriter,
    MemoActions,
    ActionReader,
    ActionsService,
    ActionPlan,
    Assignees,
    ResponsibilityChanges,
    MemoReader,
    MemosService,
    TagAdmin,
    TagsService,
    TagRelationsService,
    TenantRulesService,
    DispatchPublisher,
    Confirmations,
    StoreDefaults,
    DeparturesService,
    TransfersService,
    TransferPeople,
    VerifiedPeople,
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
