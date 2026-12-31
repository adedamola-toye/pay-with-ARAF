import { Inject, Injectable } from '@nestjs/common';
import { CONFIG, type AppConfig } from '../config';
import type { PermissionCode } from '@araf/types';
import type { ApprovalRequest } from '@araf/database';
import { AppError } from '../common/errors';
import { PrismaService, type Tx } from '../common/prisma.service';
import { AuditService, ReferenceService, toJsonRaw, type Actor } from '../common/core.services';

export type ApprovalType =
  | 'PARTNER_APPROVAL'
  | 'PARTNER_CONFIG'
  | 'PARTNER_PORTAL'
  | 'PARTNER_PRODUCTION'
  | 'PARTNER_REACTIVATION'
  | 'VENDOR_ACCOUNT'
  | 'CREDIT_POLICY'
  | 'REVIEW_DECISION'
  | 'VENDOR_PAYMENT'
  | 'REFUND'
  | 'ROLE_ASSIGNMENT'
  | 'BACKUP_CARD_CHARGE';

export const APPROVAL_PERMISSION: Record<ApprovalType, PermissionCode> = {
  PARTNER_APPROVAL: 'partner.approve',
  PARTNER_CONFIG: 'partner.approve',
  PARTNER_PORTAL: 'partner.approve',
  PARTNER_PRODUCTION: 'partner.production.approve',
  PARTNER_REACTIVATION: 'partner.approve',
  VENDOR_ACCOUNT: 'vendor.approve',
  CREDIT_POLICY: 'policy.approve',
  REVIEW_DECISION: 'review.approve',
  VENDOR_PAYMENT: 'payment.approve',
  REFUND: 'refund.approve',
  ROLE_ASSIGNMENT: 'user.approve',
  BACKUP_CARD_CHARGE: 'payment.approve',
};

/**
 * The Super Admin is the highest approving authority: when a Super Admin makes one of these requests it is
 * approved at once, without a second person (D-039). Money, credit and production go-live keep maker-checker.
 * Partner set-up includes vendor settlement accounts: a Super Admin never waits for a checker on setup.
 */
export const SUPER_ADMIN_DIRECT_TYPES: ReadonlySet<ApprovalType> = new Set<ApprovalType>([
  'ROLE_ASSIGNMENT',
  'PARTNER_APPROVAL',
  'PARTNER_CONFIG',
  'PARTNER_PORTAL',
  'PARTNER_REACTIVATION',
  'VENDOR_ACCOUNT',
]);

/**
 * Set-up requests a Super Admin may also decide as the second officer (checker) — for requests another
 * officer made. They still cannot approve their own request (maker-checker).
 */
export const SUPER_ADMIN_APPROVER_TYPES: ReadonlySet<ApprovalType> = new Set<ApprovalType>(SUPER_ADMIN_DIRECT_TYPES);

export const isSuperAdmin = (actor: Actor) => actor.type === 'STAFF' && !!actor.roles?.includes('SUPER_ADMIN');

/** A Super Admin holds the deciding authority for set-up types even if their role lacks the checker permission. */
export const canSuperAdminDecide = (type: ApprovalType, actor: Actor) => SUPER_ADMIN_APPROVER_TYPES.has(type) && isSuperAdmin(actor);

/** An approval granted directly by the Super Admin who made it has no separate checker. */
export const approvedDirectly = (r: Pick<ApprovalRequest, 'status' | 'checkerId'>) => r.status === 'APPROVED' && !r.checkerId;

export interface ApprovalHandler {
  /** Runs inside the approval transaction when the checker approves. */
  onApprove(tx: Tx, request: ApprovalRequest, checker: Actor): Promise<void>;
  /** Runs inside the transaction when rejected. */
  onReject?(tx: Tx, request: ApprovalRequest, checker: Actor): Promise<void>;
  /** Optional work after commit (e.g. calling an external system). */
  afterApprove?(request: ApprovalRequest, checker: Actor): Promise<void>;
}

/**
 * Generic maker-checker. The checker must hold the type's approval permission and must not
 * be the maker (also enforced by a database CHECK constraint).
 */
@Injectable()
export class ApprovalsService {
  private readonly handlers = new Map<ApprovalType, ApprovalHandler>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly refs: ReferenceService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  register(type: ApprovalType, handler: ApprovalHandler) {
    this.handlers.set(type, handler);
  }

  async create(
    tx: Tx,
    input: { type: ApprovalType; resourceType: string; resourceId: string; partnerId?: string | null; payload: Record<string, unknown>; summary: string; comment?: string },
    maker: Actor,
  ): Promise<ApprovalRequest> {
    const pending = await tx.approvalRequest.findFirst({ where: { type: input.type, resourceId: input.resourceId, status: 'PENDING' } });
    if (pending) throw new AppError('CONFLICT', { approval: pending.reference }, 'An approval request is already pending for this item.');
    const reference = await this.refs.next('APR', { tx });
    const req = await tx.approvalRequest.create({
      data: {
        reference,
        type: input.type,
        resourceType: input.resourceType,
        resourceId: input.resourceId,
        partnerId: input.partnerId ?? null,
        payload: toJsonRaw(input.payload),
        summary: input.summary,
        makerId: maker.id!,
        makerComment: input.comment,
      },
    });
    await this.audit.record(maker, { action: 'approval.requested', resourceType: input.resourceType, resourceId: input.resourceId, partnerId: input.partnerId, after: { type: input.type, reference }, reason: input.comment }, tx);
    // PROPOSED change to D-039, NOT approved: off unless SUPER_ADMIN_GRANT_REQUIRES_SECOND_APPROVER=true. When on,
    // granting the Super Admin role always needs a second person, so one compromised Super Admin cannot create more.
    const grantsSuperAdmin = this.config.SUPER_ADMIN_GRANT_REQUIRES_SECOND_APPROVER && input.type === 'ROLE_ASSIGNMENT' && Array.isArray(input.payload.roles) && (input.payload.roles as unknown[]).includes('SUPER_ADMIN');
    if (SUPER_ADMIN_DIRECT_TYPES.has(input.type) && isSuperAdmin(maker) && !grantsSuperAdmin) return this.approveDirectly(tx, req, maker);
    return req;
  }

  /** Super Admin: apply the request now, in the same transaction, and record it as approved by them. */
  private async approveDirectly(tx: Tx, req: ApprovalRequest, superAdmin: Actor) {
    const handler = this.handlers.get(req.type as ApprovalType);
    // Work after commit cannot run inside the caller's transaction; no direct type needs it.
    if (!handler || handler.afterApprove) throw new AppError('INTERNAL_ERROR');
    const approved = await tx.approvalRequest.update({
      where: { id: req.id },
      data: { status: 'APPROVED', checkerComment: 'Approved directly by the Super Admin (highest approving authority).', decidedAt: new Date() },
    });
    await handler.onApprove(tx, approved, superAdmin);
    await this.audit.record(
      superAdmin,
      { action: 'approval.approved_by_super_admin', resourceType: req.resourceType, resourceId: req.resourceId, partnerId: req.partnerId, reason: req.makerComment ?? undefined, approvalRef: req.reference, after: { type: req.type } },
      tx,
    );
    return approved;
  }

  async decide(id: string, decision: 'APPROVE' | 'REJECT', comment: string, checker: Actor) {
    if (!comment || comment.trim().length < 3) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'comment', message: 'A reason is required' }] });
    const request = await this.prisma.approvalRequest.findUnique({ where: { id } });
    if (!request) throw new AppError('NOT_FOUND');
    if (request.status !== 'PENDING') throw new AppError('INVALID_STATE');
    const type = request.type as ApprovalType;
    if (!canSuperAdminDecide(type, checker) && !checker.permissions?.includes(APPROVAL_PERMISSION[type])) throw new AppError('FORBIDDEN');
    if (request.makerId === checker.id) {
      await this.audit.record(checker, { action: 'approval.self_approval_blocked', resourceType: 'APPROVAL', resourceId: request.id, outcome: 'DENIED' });
      throw new AppError('MAKER_CHECKER_VIOLATION');
    }
    const handler = this.handlers.get(type);
    if (!handler) throw new AppError('INTERNAL_ERROR');
    const updated = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.approvalRequest.updateMany({
        where: { id, status: 'PENDING' },
        data: { status: decision === 'APPROVE' ? 'APPROVED' : 'REJECTED', checkerId: checker.id, checkerComment: comment, decidedAt: new Date() },
      });
      if (claimed.count !== 1) throw new AppError('CONFLICT');
      const fresh = (await tx.approvalRequest.findUnique({ where: { id } }))!;
      if (decision === 'APPROVE') await handler.onApprove(tx, fresh, checker);
      else await handler.onReject?.(tx, fresh, checker);
      await this.audit.record(
        checker,
        { action: decision === 'APPROVE' ? 'approval.approved' : 'approval.rejected', resourceType: request.resourceType, resourceId: request.resourceId, partnerId: request.partnerId, reason: comment, approvalRef: request.reference, after: { type } },
        tx,
      );
      return fresh;
    });
    if (decision === 'APPROVE') await handler.afterApprove?.(updated, checker);
    return updated;
  }

  async list(filter: { status?: string; types?: string[]; partnerId?: string }, actor: Actor) {
    const rows = await this.prisma.approvalRequest.findMany({
      where: { status: (filter.status as never) ?? undefined, type: filter.types ? { in: filter.types } : undefined, partnerId: filter.partnerId },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    const users = new Map((await this.prisma.user.findMany({ where: { id: { in: rows.flatMap((r) => [r.makerId, r.checkerId ?? '']) } }, select: { id: true, fullName: true } })).map((u) => [u.id, u.fullName]));
    return rows.map((r) => ({
      id: r.id,
      reference: r.reference,
      type: r.type,
      resource_type: r.resourceType,
      resource_id: r.resourceId,
      partner_id: r.partnerId,
      summary: r.summary,
      status: r.status,
      maker: users.get(r.makerId) ?? r.makerId,
      maker_id: r.makerId,
      is_maker: r.makerId === actor.id,
      maker_comment: r.makerComment,
      checker: r.checkerId ? users.get(r.checkerId) ?? r.checkerId : approvedDirectly(r) ? `${users.get(r.makerId) ?? r.makerId} (Super Admin)` : null,
      approved_directly: approvedDirectly(r),
      checker_comment: r.checkerComment,
      created_at: r.createdAt,
      decided_at: r.decidedAt,
      can_decide: r.status === 'PENDING' && r.makerId !== actor.id && (canSuperAdminDecide(r.type as ApprovalType, actor) || !!actor.permissions?.includes(APPROVAL_PERMISSION[r.type as ApprovalType])),
      payload: r.payload,
    }));
  }
}
