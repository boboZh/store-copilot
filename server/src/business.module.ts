import { DispatchPublisher } from './modules/notifications/notification-queue';
import { SubscriptionsController } from './modules/notifications/subscriptions.controller';
import { NotificationsController } from './modules/notifications/notifications.controller';
import { VoiceAccess } from './modules/voice/voice-gateway';
import { FilesController } from './modules/files/files.controller';
import { FilesService } from './modules/files/files.service';
import { OssService } from './modules/files/oss.service';
import { SopController } from './modules/sop/sop.controller';
import { SopFiles, SopExports } from './modules/sop/export';
import { Promotion } from './modules/sop/promotion';
import { DeparturesController } from './modules/departures/departures.controller';
import { DeparturesService } from './modules/departures/departures.service';
import { TransfersController } from './modules/transfers/transfers.controller';
import { TransfersService } from './modules/transfers/transfers.service';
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
import { CloseContextController, IamGuard } from './modules/auth/me.controller';
import { ProfileService } from './modules/auth/profile.service';
import { V2ProfileService } from './modules/auth/v2-role-sessions';
import { OperationGuard } from './modules/permissions/operation.guard';
import { APP_GUARD, APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { ExecutionContext, Injectable, CallHandler } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { TransformResponseInterceptor } from './common/interceptors/transform-response.interceptor';
import { createAppValidationPipe } from './common/pipes/app-validation.pipe';

function business(context: ExecutionContext) {
  return context
    .switchToHttp()
    .getRequest<FastifyRequest>()
    .routeOptions.url?.startsWith('/api/v1/');
}

@Injectable()
class BusinessGuard extends OperationGuard {
  override async canActivate(context: ExecutionContext) {
    return business(context) ? super.canActivate(context) : true;
  }
}
@Injectable()
class BusinessEnvelope extends TransformResponseInterceptor<unknown> {
  override intercept(context: ExecutionContext, next: CallHandler) {
    return business(context) ? super.intercept(context, next) : next.handle();
  }
}
export const businessControllers = [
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
];
export const businessProviders = [
  IamGuard,
  VerifiedPeople,
  { provide: ProfileService, useExisting: V2ProfileService },
  { provide: APP_GUARD, useClass: BusinessGuard },
  { provide: APP_INTERCEPTOR, useClass: BusinessEnvelope },
  { provide: APP_PIPE, useFactory: createAppValidationPipe },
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
];
