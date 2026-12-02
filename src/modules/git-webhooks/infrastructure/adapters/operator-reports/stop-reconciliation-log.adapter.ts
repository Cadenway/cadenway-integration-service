import { Logger } from '@nestjs/common';

import type { StopReconciliationReporter } from '../../../application/ports/outbound/reports/deletions/stop-reconciliation-reporter.port.js';

/** Warns operators, by organization ID only, of what the reconciliation of the stops found. */
export class StopReconciliationLogAdapter implements StopReconciliationReporter {
  // #region Properties
  /** Logs organization IDs and fixed messages only. */
  private readonly logger = new Logger(StopReconciliationLogAdapter.name);
  // #endregion

  // #region Methods
  /** Logs one warning for a committed release. */
  public released(organizationId: string): void {
    this.logger.warn({ organizationId }, 'Webhooks released after a missed deletion cancellation');
  }

  /** Logs one warning for a stopped organization that organization-service does not know. */
  public unknown(organizationId: string): void {
    this.logger.warn(
      { organizationId },
      'Webhooks stop kept for an organization unknown to organization-service',
    );
  }

  /** Logs one warning for a read that failed; the stops wait for the next full scan. */
  public unavailable(read: 'pending-deletions' | 'deletion-states'): void {
    this.logger.warn({ read }, 'Webhooks stop reconciliation incomplete: stops kept');
  }
  // #endregion
}
