import { Injectable } from '@nestjs/common';
import { Round, withinBudget } from './ai-access';
import { AiContextService } from './ai-context';
import type { AiJob } from './ai-queue';
import { modelRequest, parseOutput } from './output';

export type Extraction = ReturnType<typeof parseOutput>;

// The router must validate each answer before choosing a model. Only the workflow
// writer can atomically create the cards and advance the source's status.
export interface AiRuntime {
  generate(
    request: ReturnType<typeof modelRequest>,
    validate: (raw: string) => Extraction,
    beforeCall?: () => Promise<void>,
  ): Promise<Extraction>;
  accept(job: AiJob, result: Extraction): Promise<void>;
}

@Injectable()
export class AiProcessor {
  constructor(private readonly contexts: AiContextService) {}

  async process(job: Round, runtime: AiRuntime, deadline: number) {
    const ctx = await withinBudget(deadline, () => this.contexts.load(job));
    if (!ctx) return;
    // Keep the validated result local to this invocation. Reject a cached or
    // constructed response returned without going through the supplied parser.
    let validated: Extraction | undefined;
    const result = await runtime.generate(
      modelRequest(ctx),
      (raw) => {
        validated = parseOutput(ctx, raw);
        return validated;
      },
      async () => {
        const latest = await withinBudget(deadline, () => this.contexts.load(job));
        if (
          !latest ||
          JSON.stringify([...latest.people]) !== JSON.stringify([...ctx.people]) ||
          JSON.stringify(latest.categories) !== JSON.stringify(ctx.categories)
        )
          throw new Error('AI 候选或分类已变更');
      },
    );
    if (result.stream !== job.stream) throw new Error('AI 结果轨道不符');
    if (result !== validated) throw new Error('AI 结果未通过本次校验');
    // Do not hold a database transaction across the model call. The final writer
    // must repeat this guard inside its own conditional write.
    if (await this.contexts.current(job)) await runtime.accept(job, result);
  }
}
