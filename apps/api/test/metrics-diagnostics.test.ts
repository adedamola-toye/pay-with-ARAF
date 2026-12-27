import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './harness';

describe('Sandbox metrics show why queued work is stuck', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h?.prisma.outboxEvent.deleteMany({ where: { type: 'test.diagnostic' } });
    await h?.close();
  });

  it('lists stuck outbox events with the error kind only, never digits, e-mails or quoted values', async () => {
    await h.prisma.outboxEvent.create({
      data: { aggregateType: 'TEST', aggregateId: 'diag', type: 'test.diagnostic', payload: {}, availableAt: new Date(Date.now() + 86_400_000), attempts: 4, lastError: 'Unsupported state for 22200000019 "Yemi" ada@example.com' },
    });
    const res = await request(h.http).get('/metrics');
    expect(res.status).toBe(200);
    const line = res.text.split('\n').find((l) => l.startsWith('araf_outbox_stuck{type="test.diagnostic"'));
    expect(line).toBeDefined();
    expect(line).toContain('attempts="4"');
    expect(line).toContain('Unsupported state for #');
    expect(line).not.toMatch(/2220|Yemi|ada@|example\.com/);
  });
});
