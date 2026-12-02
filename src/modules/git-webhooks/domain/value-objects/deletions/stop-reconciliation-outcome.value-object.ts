/**
 * What the reconciliation of a stop did: `released` accepted the webhooks again, `rescheduled`
 * recorded a newer scheduling, `fenced` recorded the final deletion observed, and `kept` changed
 * nothing.
 */
export type StopReconciliationOutcome = 'released' | 'rescheduled' | 'fenced' | 'kept';
