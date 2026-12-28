import { Injectable } from '@nestjs/common';
import type { Models } from '../../infra/prisma/prisma.service';
import { InspectionWriter } from '../inspections/inspection-writer';
import { MemoWriter } from '../memos/memo-writer';
import type { PeopleCheck } from '../permissions/verified-people';
import type { AiAccess } from './ai-access';
import type { Extraction } from './ai-processor';
import type { AiJob } from './ai-queue';

export type Checked = Awaited<ReturnType<AiAccess['lock']>> & PeopleCheck;

@Injectable()
export class AiResultWriter {
  constructor(
    private readonly memos: MemoWriter,
    private readonly inspections: InspectionWriter,
  ) {}

  async accept(job: AiJob, result: Extraction, tx: Models, checked: Checked) {
    if (result.stream === 'A') return this.memos.accept(job, result, tx, checked.recipient);
    function snapshot(person: { membershipId: string; name: string }) {
      const { membershipId } = person;
      const member = checked.members.get(membershipId);
      if (!member) throw new Error('人员核验缺失');
      return { membershipId, accountId: member.accountId, nameSnapshot: person.name };
    }
    const cards = result.cards.map((card) => {
      const targets = card.targets
        .filter((t) => checked.roster.get(t.membershipId)?.evaluate)
        .map(snapshot);
      // A known explicit choice is a draft, never an assignment. Keeping its identity even
      // if it just expired makes the editor require reselection instead of applying a default.
      const candidate = card.assignee;
      const eligible =
        candidate &&
        card.suggestedActionType &&
        checked.roster.get(candidate.membershipId)?.execute.includes(card.suggestedActionType);
      const specified = candidate ? snapshot(candidate) : null;
      // Use current names only for eligible relations. Stale choices keep their input
      // snapshot, without revealing directory changes or becoming a task.
      if (eligible && specified)
        specified.nameSnapshot = checked.members.get(specified.membershipId)!.displayName;
      return {
        original: card,
        specified,
        targets,
        fields: {
          category_id: card.categoryId,
          tag_item_ids: card.tagItemIds,
          free_keywords: card.freeKeywords,
          risk_level: card.riskLevel,
          summary: card.summary,
          generate_action: card.generateAction,
          suggested_action_type: card.suggestedActionType,
          deadline_at: card.deadlineAt ? new Date(card.deadlineAt) : null,
          evidence_image_urls: [],
          assignee_membership_id: specified?.membershipId ?? null,
          target_membership_ids: targets.map((t) => t.membershipId),
        },
      };
    });
    await this.inspections.accept(job, { cards, inspectMode: result.inspectMode }, tx);
  }
}
