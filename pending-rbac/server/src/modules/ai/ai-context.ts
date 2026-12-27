import { Injectable } from '@nestjs/common';
import { InspectMode, StoreLifecycleStage, Stream } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { TagsService } from '../tags/tags.service';
import type { AiJob } from './ai-queue';

export type Dictionary = Awaited<ReturnType<TagsService['forPrompt']>>;
export interface Person {
  userId: string;
  name: string;
  role: string;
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

export function shanghaiTime(now: Date) {
  return new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 19) + '+08:00';
}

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

function sourceFilter(job: AiJob) {
  if (requestContext.requireTenant() !== job.tenantId) throw new Error('AI 任务租户不符');
  return { id: job.sourceId, aiRetryCount: job.retryCount };
}

@Injectable()
export class AiContextService {
  constructor(
    private readonly db: PrismaService,
    private readonly tags: TagsService,
  ) {}

  async current(job: AiJob) {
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

  async load(job: AiJob): Promise<AiContext | null> {
    const where = sourceFilter(job);
    const select = { storeLifecycleSnapshot: true, store: { select: { name: true } } } as const;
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
              supervisorUserId: true,
              supervisorNameSnapshot: true,
              inspectMode: true,
              submittedInspectMode: true,
            },
          });
    if (!source) return null;

    const people = new Map<string, Person>();
    if ('rawText' in source) {
      const bindings = await this.db.userStoreRole.findMany({
        where: {
          storeId: source.storeId,
          status: 'ACTIVE',
          roleCode: { in: ['MANAGER', 'STAFF', 'PART_TIME'] },
        },
        select: { userId: true, userNameSnapshot: true, roleCode: true },
        orderBy: [{ roleCode: 'desc' }, { id: 'asc' }],
      });
      const roles: Record<string, string> = { MANAGER: '店长', STAFF: '店员', PART_TIME: '兼职' };
      const seen = new Set<string>();
      for (const binding of bindings) {
        if (seen.has(binding.userId)) continue;
        seen.add(binding.userId);
        people.set('U' + seen.size, {
          userId: binding.userId,
          name: binding.userNameSnapshot,
          role: roles[binding.roleCode],
        });
      }
      people.set('S1', {
        userId: source.supervisorUserId,
        name: source.supervisorNameSnapshot,
        role: '督导',
      });
    }

    const categories = enabledDictionary(job.stream, await this.tags.forPrompt(job.stream));
    return {
      stream: job.stream,
      transcript: 'rawText' in source ? source.rawText : source.contentText,
      referenceTime: shanghaiTime(new Date()),
      storeName: source.store.name,
      stage: source.storeLifecycleSnapshot,
      inspectMode: 'rawText' in source ? (source.submittedInspectMode ?? source.inspectMode) : null,
      people,
      categories,
    };
  }
}
