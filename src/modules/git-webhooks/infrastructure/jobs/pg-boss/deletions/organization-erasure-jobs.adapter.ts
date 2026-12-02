import { JobProducer, type JobsTransaction } from '@cadenway/nest-jobs/runtime';
import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';

import type { DatabaseSchema, TransactionScope } from '@cadenway/nest-common/database';

import { ORGANIZATION_ERASURE_QUEUE } from '../../../../../../config/job-queues.js';

/** Records and inspects the erasure jobs of a deleted organization in its tenant transaction. */
@Injectable()
export class OrganizationErasureJobsProducer {
  // #region Constructor
  /** Uses the kit's transaction-bound producer. */
  public constructor(@Inject(JobProducer) private readonly producer: JobProducer) {}
  // #endregion

  // #region Methods
  /**
   * Enqueues an erasure of the transaction's organization: without `attempt`, the first one,
   * queued once while pg-boss keeps its row; with it, the job of that recovery attempt. Returns
   * whether a runnable job was inserted.
   */
  public async enqueue(scope: JobsTransaction, attempt?: number): Promise<boolean> {
    if (scope.organizationId === null) {
      throw new Error('An organization erasure job requires a tenant transaction.');
    }
    const result = await this.producer.enqueue(scope, ORGANIZATION_ERASURE_QUEUE.name, null, {
      occurrenceKey: attempt === undefined ? 'erase' : `erase:attempt:${String(attempt)}`,
    });
    return !result.duplicate;
  }

  /** Whether an erasure job of the transaction's organization is waiting, retrying or running. */
  public async isRunning(scope: TransactionScope<DatabaseSchema>): Promise<boolean> {
    if (scope.kind !== 'tenant' || scope.organizationId === null) {
      throw new Error('An organization erasure job requires a tenant transaction.');
    }
    const result = await scope.db.execute<{ readonly running: boolean }>(sql`
      select exists (
        select 1 from pgboss.job
         where name = ${ORGANIZATION_ERASURE_QUEUE.name}
           and state in ('created', 'retry', 'active')
           and lower(data ->> 'organizationId') = ${scope.organizationId}
      ) as running`);
    return result.rows[0]?.running === true;
  }
  // #endregion
}
