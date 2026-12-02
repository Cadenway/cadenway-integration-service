import { JobProducer, type JobsTransaction } from '@cadenway/nest-jobs/runtime';
import { Inject, Injectable } from '@nestjs/common';

import { ORGANIZATION_ERASURE_QUEUE } from '../../../../../../config/job-queues.js';

/** Records the erasure job of a deleted organization in the transaction of its tombstone. */
@Injectable()
export class OrganizationErasureJobsProducer {
  // #region Constructor
  /** Uses the kit's transaction-bound producer. */
  public constructor(@Inject(JobProducer) private readonly producer: JobProducer) {}
  // #endregion

  // #region Methods
  /**
   * Enqueues the erasure of the transaction's organization once: the occurrence is the same for
   * every call while pg-boss keeps the job row. Returns whether a runnable job was inserted.
   */
  public async enqueue(scope: JobsTransaction): Promise<boolean> {
    if (scope.organizationId === null) {
      throw new Error('An organization erasure job requires a tenant transaction.');
    }
    const result = await this.producer.enqueue(scope, ORGANIZATION_ERASURE_QUEUE.name, null, {
      occurrenceKey: 'erase',
    });
    return !result.duplicate;
  }
  // #endregion
}
