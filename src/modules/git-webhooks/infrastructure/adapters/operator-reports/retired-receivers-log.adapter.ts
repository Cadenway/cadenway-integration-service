import { Logger } from '@nestjs/common';

import type { GitWebhookReceiver } from '../../../application/models/deliveries/git-webhook-receiver.model.js';
import type { RetiredReceiversReporter } from '../../../application/ports/outbound/reports/deletions/retired-receivers-reporter.port.js';

/**
 * Warns operators, by binding ID only, about the receivers of an erased organization still listed
 * in `GIT_WEBHOOK_RECEIVERS`: their signing credentials live in the deployment configuration, which
 * the service cannot change. The erased registration already refuses every delivery they sign.
 */
export class RetiredReceiversLogAdapter implements RetiredReceiversReporter {
  // #region Properties
  /** Logs binding IDs and the organization ID, never a credential. */
  private readonly logger = new Logger(RetiredReceiversLogAdapter.name);
  // #endregion

  // #region Constructor
  /** Binds the receivers of the validated configuration. */
  public constructor(private readonly receivers: readonly GitWebhookReceiver[]) {}
  // #endregion

  // #region Methods
  /** Logs one warning when the organization still has configured receivers. */
  public report(organizationId: string): void {
    const bindingIds = this.receivers
      .filter((receiver) => receiver.organizationId === organizationId)
      .map((receiver) => receiver.bindingId);
    if (bindingIds.length === 0) return;
    this.logger.warn(
      { organizationId, bindingIds },
      'Remove the receivers of an erased organization from GIT_WEBHOOK_RECEIVERS',
    );
  }
  // #endregion
}
