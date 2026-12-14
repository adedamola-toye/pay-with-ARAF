import { Body, Controller, Get, HttpCode, Param, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { Ctx, CustomerPortal, Public, type AuthedRequest } from '../auth/auth.guard';
import { EligibilityService } from '../credit/eligibility.service';
import { AccountService } from './account.service';

/**
 * The signed-in ARAF customer's own dashboard API. Authorisation always comes from the dashboard session
 * (`req.customerPortal.customerId`); no customer or merchant identifier is ever accepted from the request, and merchant
 * API keys can never reach these routes (they are not `@ApiKey` routes and require the customer's own cookie + CSRF token).
 */
@Controller('api/customer')
export class CustomerAccountController {
  constructor(
    private readonly accounts: AccountService,
    private readonly eligibility: EligibilityService,
  ) {}

  private id(req: AuthedRequest) {
    return req.customerPortal!.customerId;
  }

  // ---- Authentication (passwordless: OTP to the phone linked to the BVN record) -----------------------------

  @Post('auth/otp/request')
  @HttpCode(200)
  @Public()
  requestOtp(@Body() body: unknown, @Ctx() req: AuthedRequest) {
    const { bvn } = z.object({ bvn: z.string().max(20) }).strict().parse(body);
    return this.accounts.requestLoginOtp(bvn, req);
  }

  @Post('auth/otp/verify')
  @HttpCode(200)
  @Public()
  verifyOtp(@Body() body: unknown, @Ctx() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    const { bvn, code } = z.object({ bvn: z.string().max(20), code: z.string().regex(/^\d{6}$/) }).strict().parse(body);
    return this.accounts.verifyLoginOtp(bvn, code, res, req);
  }

  /** Redeem the single-use token issued by an OTP-verified checkout for a dashboard session. */
  @Post('auth/handoff')
  @HttpCode(200)
  @Public()
  handoff(@Body() body: unknown, @Ctx() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    const { token } = z.object({ token: z.string().min(20).max(200) }).strict().parse(body);
    return this.accounts.redeemHandoff(token, res, req);
  }

  @Post('auth/logout')
  @HttpCode(200)
  @CustomerPortal()
  async logout(@Ctx() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    await this.accounts.revokePortalSession(req.customerPortal!.sessionId, res);
    return { ok: true };
  }

  // ---- Dashboard ----------------------------------------------------------------------------------------------

  @Get('profile')
  @CustomerPortal()
  profile(@Ctx() req: AuthedRequest) {
    return this.accounts.profile(this.id(req));
  }

  @Get('applications')
  @CustomerPortal()
  applications(@Ctx() req: AuthedRequest) {
    return this.accounts.applications(this.id(req));
  }

  @Get('financing')
  @CustomerPortal()
  financing(@Ctx() req: AuthedRequest) {
    return this.accounts.financing(this.id(req));
  }

  @Get('purchases')
  @CustomerPortal()
  purchases(@Ctx() req: AuthedRequest) {
    return this.accounts.purchases(this.id(req));
  }

  @Get('documents')
  @CustomerPortal()
  documents(@Ctx() req: AuthedRequest) {
    return this.accounts.documents(this.id(req));
  }

  /** Immutable acceptance evidence for one of the customer's own applications (404 for anyone else's). */
  @Get('applications/:reference/acceptance-record')
  @CustomerPortal()
  acceptanceRecord(@Param('reference') reference: string, @Ctx() req: AuthedRequest) {
    return this.accounts.acceptanceRecords(this.id(req), reference);
  }

  /** Downloadable acknowledgement of the accepted indicative offer (existing offer-summary PDF). */
  @Get('applications/:reference/acknowledgement.pdf')
  @CustomerPortal()
  async acknowledgement(@Param('reference') reference: string, @Ctx() req: AuthedRequest, @Res() res: Response) {
    const app = await this.accounts.ownedApplication(this.id(req), reference);
    const offerId = await this.accounts.acceptedOfferId(app.id);
    if (!offerId) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
    const pdf = await this.eligibility.offerSummaryPdf(app.id, offerId);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="araf-application-acknowledgement.pdf"');
    return res.send(pdf);
  }
}
