import { organizationDeletedV1Schema } from '@cadenway/contracts/events/organization-service';
import type { Job, JobWorkerRegistry } from '@cadenway/nest-jobs/runtime';
import { Logger, type OnApplicationBootstrap } from '@nestjs/common';

import type { EraseOrganizationGitData } from '../../../../application/use-cases/commands/deletions/erase-organization-git-data/erase-organization-git-data.use-case.js';

/**
 * Worker of `integration.erase-organization`: erases the Git data of the organization of the job
 * envelope, queued with its tombstone. A failed run keeps a fixed diagnostic and its retry resumes
 * from what is left. A run that waits for live Git jobs of the organization fails too, so the queue
 * retries it with backoff; once its retries run out, the recovery queues a new job.
 */
export class EraseOrganizationGitDataJobHandler implements OnApplicationBootstrap {
  // #region Properties
  /** Reports counts only. */
  private readonly logger = new Logger(EraseOrganizationGitDataJobHandler.name);
  // #endregion

  // #region Constructor
  /** Binds the worker registry, the erasure and its queue. */
  public constructor(
    private readonly workers: Pick<JobWorkerRegistry, 'work'>,
    private readonly command: Pick<EraseOrganizationGitData, 'execute'>,
    private readonly queue: string,
  ) {}
  // #endregion

  // #region Methods
  /** Starts the erasure worker on this replica. */
  public async onApplicationBootstrap(): Promise<void> {
    await this.workers.work(this.queue, (job) => this.handle(job));
  }

  /** Takes the tenant from the queue envelope only. */
  public async handle(job: Job): Promise<void> {
    job.signal.throwIfAborted();
    const organization = organizationDeletedV1Schema.shape.organizationId.safeParse(
      job.organizationId,
    );
    if (!organization.success) throw new Error('Organization erasure job has an invalid envelope.');
    let output: Awaited<ReturnType<EraseOrganizationGitData['execute']>>;
    try {
      output = await this.command.execute({
        organizationId: organization.data.toLowerCase(),
        signal: job.signal,
      });
    } catch {
      throw new Error('Organization erasure did not complete.');
    }
    if (output.outcome === 'waiting') {
      throw new Error('Organization erasure waits for live Git jobs.');
    }
    if (output.outcome === 'erased') {
      this.logger.log(
        { jobId: job.id, batches: output.batches, rows: output.rows },
        'Organization Git data erased',
      );
    }
  }
  // #endregion
}
