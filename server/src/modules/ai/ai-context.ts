import { isWorkerV2 } from '../permissions/jobs-v2';
import { shanghaiTime } from '../../common/time/shanghai';
import { AiAccess, Round } from './ai-access';
import { Injectable } from '@nestjs/common';
import { ActionItemType, InspectMode, StoreLifecycleStage, Stream } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { TagsService } from '../tags/tags.service';

export type Dictionary = Awaited<ReturnType<TagsService['forPrompt']>>;
export interface Person {
  membershipId: string;
  name: string;
  execute: ActionItemType[];
  evaluate: boolean;
}
export interface AiContext {
  stream: Stream;
  transcript: string;
  referenceTime: string;
  storeName: string;
  stage: StoreLifecycleStage;
  inspectMode: InspectMode | null;
  people: Map<string, Person>;
  categories: Dictionary;
}

export { shanghaiTime };

function enabledDictionary(stream: Stream, input: Dictionary) {
  const categories = input.map((category) => ({
    ...category,
    items: category.items.filter((item) => item.status === 'ENABLED'),
  }));
  if (
    !categories.some((c) => c.code === 'OTHER') ||
    new Set(categories.map((c) => c.name)).size !== categories.length ||
    new Set(categories.map((c) => c.code)).size !== categories.length
  )
    throw new Error('AI 一级分类缺失或重复');
  for (const c of categories) {
    if (
      c.workstream !== stream ||
      c.items.length > 20 ||
      c.items.filter((tag) => tag.is_default_other).length !== 1 ||
      c.items.some((tag) => tag.category_id !== c.id || !tag.name.trim()) ||
      new Set(c.items.map((tag) => tag.name)).size !== c.items.length
    )
      throw new Error('AI 启用字典不符合轨道、大类或数量约束');
  }
  return categories;
}

function sourceFilter(job: Round) {
  if (requestContext.requireTenant() !== job.tenantId) throw new Error('AI 任务租户不符');
  return { id: job.sourceId, aiRetryCount: job.retryCount, aiAttemptCount: job.attempt };
}

@Injectable()
export class AiContextService {
  constructor(
    private readonly db: PrismaService,
    private readonly tags: TagsService,
    private readonly access: AiAccess,
  ) {}

  async current(job: Round) {
    const where = sourceFilter(job);
    const select = { id: true } as const;
    const row =
      job.stream === 'A'
        ? await this.db.voiceMemo.findFirst({ where: { ...where, aiStatus: 'PENDING' }, select })
        : await this.db.inspectionSession.findFirst({
            where: { ...where, aiStatus: 'PROCESSING' },
            select,
          });
    return !!row;
  }

  async load(job: Round): Promise<AiContext | null> {
    const where = sourceFilter(job);
    const isolated = isWorkerV2(this.db);
    const select = {
      storeLifecycleSnapshot: true,
      storeId: true,
      store: isolated ? false : { select: { name: true } },
    } as const;
    const source =
      job.stream === 'A'
        ? await this.db.voiceMemo.findFirst({
            where: { ...where, aiStatus: 'PENDING' },
            select: { ...select, contentText: true },
          })
        : await this.db.inspectionSession.findFirst({
            where: { ...where, aiStatus: 'PROCESSING' },
            select: {
              ...select,
              storeId: true,
              rawText: true,

              inspectMode: true,
              submittedInspectMode: true,
            },
          });
    if (!source) return null;

    const people = await this.access.roster(job);
    const categories = enabledDictionary(job.stream, await this.tags.forPrompt(job.stream));
    return {
      stream: job.stream,
      transcript: 'rawText' in source ? source.rawText : source.contentText,
      referenceTime: shanghaiTime(new Date()),
      storeName: isolated
        ? (await this.db.replicaStores([source.storeId]))[0].name
        : source.store.name,
      stage: source.storeLifecycleSnapshot,
      inspectMode: 'rawText' in source ? (source.submittedInspectMode ?? source.inspectMode) : null,
      people,
      categories,
    };
  }
}
