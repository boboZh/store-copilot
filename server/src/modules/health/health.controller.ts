import { PublicProbe } from '@/modules/permissions/operation.guard';
import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { HealthCheck, HealthCheckService, HealthIndicatorService } from '@nestjs/terminus';
import { PrismaService } from '@/infra/prisma/prisma.service';
import { RedisService } from '@/infra/redis/redis.service';

@ApiTags('Health')
@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly healthIndicator: HealthIndicatorService,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  @PublicProbe()
  @Get('live')
  @ApiOperation({ summary: '进程存活探针（Liveness）' })
  live() {
    return {
      status: 'ok',
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    };
  }

  @PublicProbe()
  @Get('ready')
  @HealthCheck()
  @ApiOperation({ summary: '依赖就绪探针（Readiness：PostgreSQL + Redis）' })
  ready() {
    return this.health.check([
      async () => {
        const indicator = this.healthIndicator.check('postgres');
        try {
          await this.prisma.ping();
          return indicator.up();
        } catch (error) {
          return indicator.down({
            message: error instanceof Error ? error.message : 'PostgreSQL unavailable',
          });
        }
      },
      async () => {
        const indicator = this.healthIndicator.check('redis');
        try {
          const pong = await this.redis.ping();
          if (pong !== 'PONG') {
            return indicator.down({ message: `Unexpected reply: ${pong}` });
          }
          return indicator.up();
        } catch (error) {
          return indicator.down({
            message: error instanceof Error ? error.message : 'Redis unavailable',
          });
        }
      },
    ]);
  }
}
