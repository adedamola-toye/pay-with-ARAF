import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHarness, type Harness } from './harness';
import { NotificationsService } from '../src/notifications/notifications.service';
import { DEAD_LETTERED, NOTIFICATION_RETRY_WINDOW_MS, WorkerService } from '../src/worker/worker.service';

/**
 * An admin invitation was e-mailed ~200 times overnight: the e-mail went out, a later step of the job failed, and
 * the outbox retried it every 15 minutes with no limit. Once sent, a message must not be sent again, and a message
 * that keeps failing must stop being retried.
 */
describe('Notifications are never re-sent in a loop', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h?.prisma.outboxEvent.deleteMany({ where: { aggregateId: { startsWith: 'resend-test' } } });
    await h?.close();
  });

  const invitation = (to: string) => ({
    environment: 'SANDBOX',
    audience: 'BANK',
    templateCode: 'USER_INVITATION',
    channel: 'EMAIL',
    destination: to,
    vars: { full_name: 'Test Person', link: 'https://admin.example.test/invite/inv_test', portal: 'admin portal' },
  });

  it('a sent e-mail whose history cannot be saved still completes the job (no second send)', () => {
    const sent: string[] = [];
    const prisma = {
      notificationTemplate: { findFirst: async () => ({ subject: 'You have been invited', body: 'Hello {{full_name}}: {{link}}' }) },
      notification: { create: () => Promise.reject(new Error('history write failed')) },
    };
    const providers = { for: () => ({ notifications: { send: async (m: { destination: string }) => { sent.push(m.destination); return { providerRef: 'p1' }; } } }) };
    const svc = new NotificationsService(prisma as never, {} as never, providers as never);
    return expect(svc.deliver(invitation('boss@altbank.example') as never))
      .resolves.toBeUndefined()
      .then(() => expect(sent).toEqual(['boss@altbank.example']));
  });

  it('a message that keeps failing is parked after the retry window instead of retrying forever', async () => {
    const worker = h.app.get(WorkerService);
    const notifications = h.app.get(NotificationsService);
    const spy = vi.spyOn(notifications, 'deliver').mockRejectedValue(new Error('template store unavailable'));
    try {
      const ev = await h.prisma.outboxEvent.create({
        data: { aggregateType: 'NOTIFICATION', aggregateId: 'resend-test-1', type: 'notification.send', payload: invitation('x@altbank.example'), attempts: 9, createdAt: new Date(Date.now() - NOTIFICATION_RETRY_WINDOW_MS - 60_000) },
      });
      await worker.processOutbox(); // fails again, older than the retry window: parked
      const after = await h.prisma.outboxEvent.findUniqueOrThrow({ where: { id: ev.id } });
      expect(after.attempts).toBe(10);
      expect(after.processedAt).not.toBeNull();
      expect(after.lastError).toMatch(new RegExp(`^${DEAD_LETTERED} after 10 attempts: template store unavailable`));

      // A recent message that fails, even many times, is retried with back-off, not parked.
      const early = await h.prisma.outboxEvent.create({
        data: { aggregateType: 'NOTIFICATION', aggregateId: 'resend-test-2', type: 'notification.send', payload: invitation('y@altbank.example'), attempts: 9 },
      });
      await worker.processOutbox();
      const retried = await h.prisma.outboxEvent.findUniqueOrThrow({ where: { id: early.id } });
      expect(retried.processedAt).toBeNull();
      expect(retried.availableAt.getTime()).toBeGreaterThan(Date.now());
      // Other queued notifications in the shared test database may pass through too; count only these two.
      const mine = spy.mock.calls.filter(([m]) => ['x@altbank.example', 'y@altbank.example'].includes((m as { destination: string }).destination));
      expect(mine).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });
});
