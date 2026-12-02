import { Logger } from '@nestjs/common';

import type { ReleasedStopsReporter } from '../../../application/ports/outbound/reports/deletions/released-stops-reporter.port.js';

/**
 * Warns operators, by organization ID only, of each organization whose inbound webhooks the
 * recovery accepted again after a missed deletion cancellation.
 */
export class ReleasedStopsLogAdapter implements ReleasedStopsReporter {
  // #region Properties
  /** Logs the organization ID only. */
  private readonly logger = new Logger(ReleasedStopsLogAdapter.name);
  // #endregion

  // #region Methods
  /** Logs one warning for a committed release. */
  public report(organizationId: string): void {
    this.logger.warn({ organizationId }, 'Webhooks released after a missed deletion cancellation');
  }
  // #endregion
}
