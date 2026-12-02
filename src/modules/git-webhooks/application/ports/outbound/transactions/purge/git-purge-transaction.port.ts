import type { GitPurgeBatch } from '../../../../models/purge/git-purge-batch.model.js';

/** Groups the terminal marker, deletion batch and continuation in a single transaction. */
export interface GitPurgeTransaction {
  // #region Properties
  /**
   * Whether the organization is deleted for good. Holds the organization deletion lock shared, so
   * a final deletion is recorded only after this transaction ends.
   */
  readonly organizationDeleted: () => Promise<boolean>;

  /** Marks the task as permanently purged and returns whether another pass may be needed. */
  readonly purge: (taskKey: string) => Promise<{ readonly hasMore: boolean }>;

  /** Records the next pass under the same transaction. */
  readonly enqueue: (batch: GitPurgeBatch) => Promise<void>;
  // #endregion
}
