import { Request, Response, NextFunction } from 'express';
import { StatusCodes } from 'http-status-codes';
import type { IUser } from '../interfaces/IUser';
import logger from '../config/logger';
import { deliveryProofService } from '../services/deliveryProofService';
import handoffTokenService, { HandoffScanContext } from '../services/handoffTokenService';
import { sendSuccess } from '../utils/responseWrapper';

/**
 * Handoff (QR) token lifecycle endpoints (#376) + backend-orchestrated
 * on-chain completion trigger (#373). State-machine enforcement lives in
 * handoffTokenService; completion submission in deliveryProofService.
 */

function scanContext(req: Request): HandoffScanContext {
  const user = (req as Request & { user?: IUser }).user;
  return {
    device: String(req.headers['user-agent'] ?? '').slice(0, 512),
    ip: req.ip?.slice(0, 64),
    actorId: user?._id ? String(user._id) : undefined,
  };
}

/** POST /api/v1/deliveries/:id/handoff/verify — one-time verification. */
export async function verifyHandoffQr(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const token = typeof req.body?.token === 'string' ? req.body.token : '';
    const result = await handoffTokenService.verifyToken({
      deliveryId: req.params.id,
      token,
      context: scanContext(req),
    });
    // #373: submit on-chain completion now handoff is verified. Failure
    // never undoes verification — service retries/DLQs, delivery stays
    // in_progress until on-chain success. Outcome reported, not thrown.
    let onChainCompletion: { outcome: string; transactionHash?: string } = { outcome: 'dlq' };
    try {
      const completion = await deliveryProofService.submitOnChainCompletion(result.deliveryId);
      onChainCompletion = {
        outcome: completion.outcome,
        ...(completion.transactionHash ? { transactionHash: completion.transactionHash } : {}),
      };
    } catch (error) {
      logger.error(
        `[Handoff] On-chain completion trigger failed — delivery=${result.deliveryId}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
    sendSuccess(
      res,
      {
        verified: result.verified,
        deliveryId: result.deliveryId,
        state: result.state,
        verifiedAt: result.verifiedAt,
        expiresAt: result.expiresAt,
        onChainCompletion,
      },
      'Handoff verified',
      StatusCodes.OK,
    );
  } catch (error) {
    next(error);
  }
}

/** GET /api/v1/deliveries/:id/handoff/status */
export async function getHandoffStatus(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const status = await handoffTokenService.getStatus(req.params.id);
    sendSuccess(res, status, 'Handoff token status retrieved', StatusCodes.OK);
  } catch (error) {
    next(error);
  }
}

/** POST /api/v1/deliveries/:id/handoff/revoke */
export async function revokeHandoffToken(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    const status = await handoffTokenService.revokeCurrentToken(req.params.id, reason);
    sendSuccess(res, status, 'Handoff token revoked', StatusCodes.OK);
  } catch (error) {
    next(error);
  }
}
