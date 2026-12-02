import type { GitWebhookReceiver } from '../../../../models/deliveries/git-webhook-receiver.model.js';
import type { GitDeliveryTransaction } from './git-delivery-transaction.port.js';

/** Looks up an opaque receiver and owns its tenant-scoped admission transaction. */
export interface GitDeliveryUnitOfWork {
  // #region Properties
  /** Selects signing credentials for the receiver from trusted settings. */
  readonly findReceiver: (
    bindingId: string,
    provider: 'github' | 'gitlab',
  ) => Promise<GitWebhookReceiver | null>;

  /**
   * Locks and rechecks active receiver revision before using its tenant transaction. `stopped`
   * marks an active receiver whose organization's inbound webhooks are stopped by a pending
   * deletion: the work does not run and nothing is recorded.
   */
  readonly run: <T>(
    receiver: GitWebhookReceiver,
    work: (transaction: GitDeliveryTransaction) => Promise<T>,
  ) => Promise<
    | { readonly active: false; readonly stopped?: true }
    | { readonly active: true; readonly result: T }
  >;
  // #endregion
}
