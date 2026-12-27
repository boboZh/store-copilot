import { Module } from '@nestjs/common';
import { AiQueue } from './ai-queue';

// The HTTP process only publishes jobs. The consumer has a separate Nest context.
@Module({ providers: [AiQueue], exports: [AiQueue] })
export class AiModule {}
