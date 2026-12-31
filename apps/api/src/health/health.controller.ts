import { Controller, Get, Inject, Res } from '@nestjs/common';
import type { Response } from 'express';
import { CONFIG, type AppConfig } from '../config';
import { PrismaService } from '../common/prisma.service';
import { RateLimitService } from '../common/core.services';
import { Public } from '../auth/auth.guard';

@Controller()
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RateLimitService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  @Get('health/live')
  @Public()
  live() {
    return { status: 'ok' };
  }

  @Get('health/ready')
  @Public()
  async ready(@Res({ passthrough: true }) res: Response) {
    const db = await this.prisma.$queryRawUnsafe('SELECT 1').then(() => true).catch(() => false);
    const redis = await this.redis.ping();
    const ok = db && redis;
    res.status(ok ? 200 : 503);
    return { status: ok ? 'ready' : 'degraded', checks: { database: db, redis }, environment: this.config.PLATFORM_ENVIRONMENT, live_operations: this.config.LIVE_OPERATIONS_ENABLED };
  }

  /** Technical metrics only (queue depths, failures). Restrict at the ingress in shared environments. */
  @Get('metrics')
  @Public()
  async metrics(@Res() res: Response) {
    const [outbox, outboxParked, webhooksPending, webhooksDead, unknownPayments, openExceptions, analysisPending] = await Promise.all([
      this.prisma.outboxEvent.count({ where: { processedAt: null } }),
      this.prisma.outboxEvent.count({ where: { lastError: { startsWith: 'DEAD_LETTERED' } } }),
      this.prisma.webhookDelivery.count({ where: { status: { in: ['PENDING', 'RETRYING'] } } }),
      this.prisma.webhookDelivery.count({ where: { status: 'DEAD_LETTERED' } }),
      this.prisma.vendorPaymentInstruction.count({ where: { status: { in: ['UNKNOWN', 'RECONCILIATION_REQUIRED'] } } }),
      this.prisma.operationalException.count({ where: { status: { in: ['OPEN', 'IN_PROGRESS', 'ESCALATED'] } } }),
      this.prisma.statementAnalysisJob.count({ where: { status: { in: ['SUBMITTED', 'PROCESSING'] } } }),
    ]);
    const lines = [
      ['araf_outbox_backlog', outbox],
      ['araf_outbox_parked', outboxParked],
      ['araf_webhook_deliveries_pending', webhooksPending],
      ['araf_webhook_deliveries_dead_lettered', webhooksDead],
      ['araf_vendor_payments_unknown', unknownPayments],
      ['araf_operational_exceptions_open', openExceptions],
      ['araf_statement_analysis_in_flight', analysisPending],
    ].map(([k, v]) => `# TYPE ${k} gauge\n${k} ${v}`);
    // Sandbox only: why queued work is stuck, without anyone needing the host's logs. Error kinds only — digits,
    // e-mail addresses and quoted values are stripped, and nothing is shown for SANDBOX-less (real) environments.
    if (this.config.PLATFORM_ENVIRONMENT === 'SANDBOX') {
      const [stuck, submissions] = await Promise.all([
        this.prisma.outboxEvent.findMany({ where: { processedAt: null, lastError: { not: null } }, select: { type: true, attempts: true, lastError: true }, orderBy: { createdAt: 'desc' }, take: 5 }),
        this.prisma.arafSubmission.findMany({ where: { status: { in: ['RETRY_SCHEDULED', 'UNCERTAIN', 'FAILED', 'SUBMITTING'] } }, select: { status: true, attempts: true, lastError: true }, orderBy: { updatedAt: 'desc' }, take: 5 }),
      ]);
      const clean = (m: string | null) => (m ?? '').replace(/\S+@\S+/g, '<email>').replace(/["'`][^"'`]*["'`]/g, '<value>').replace(/\d+/g, '#').replace(/[\n\r"\\]/g, ' ').slice(0, 120);
      for (const e of stuck) lines.push(`araf_outbox_stuck{type="${e.type}",attempts="${e.attempts}",error="${clean(e.lastError)}"} 1`);
      for (const s2 of submissions) lines.push(`araf_submission_stuck{status="${s2.status}",attempts="${s2.attempts}",error="${clean(s2.lastError)}"} 1`);
    }
    res.setHeader('Content-Type', 'text/plain; version=0.0.4');
    res.send(lines.join('\n') + '\n');
  }
}
