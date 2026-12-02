import type { Job, JobScheduler, JobWorkerRegistry } from '@cadenway/nest-jobs/runtime';
import { Logger, type OnApplicationBootstrap } from '@nestjs/common';

import type { RecoverDeletedOrganizations } from '../../../../application/use-cases/commands/deletions/recover-deleted-organizations/recover-deleted-organizations.use-case.js';

/** Key of the stored schedule of the recovery. */
const scheduleKey = 'every-ten-minutes';

/**
 * Schedule and worker of `integration.recover-deleted-organizations`, a system job without
 * organization. While `INTEGRATION_ORGANIZATION_DELETION_ENABLED` is on, every replica stores the
 * same schedule, every ten minutes in UTC, so the first run follows the start within ten minutes;
 * while it is off, the stored schedule is removed and a job still queued does nothing. The worker
 * is registered in both cases, so such a job drains.
 */
export class RecoverDeletedOrganizationsJobHandler implements OnApplicationBootstrap {
  // #region Properties
  /** Reports counts only; the recovery reports each release as soon as it commits. */
  private readonly logger = new Logger(RecoverDeletedOrganizationsJobHandler.name);
  // #endregion

  // #region Constructor
  /** Binds the queue, its schedule, the recovery and the switch. */
  public constructor(
    private readonly workers: Pick<JobWorkerRegistry, 'work'>,
    private readonly scheduler: Pick<JobScheduler, 'schedule' | 'unschedule'>,
    private readonly command: Pick<RecoverDeletedOrganizations, 'execute'>,
    private readonly queue: string,
    private readonly enabled: boolean,
  ) {}
  // #endregion

  // #region Methods
  /** Stores or removes the schedule, then starts consuming the queue. */
  public async onApplicationBootstrap(): Promise<void> {
    if (this.enabled) {
      await this.scheduler.schedule(this.queue, '*/10 * * * *', {
        key: scheduleKey,
        timeZone: 'UTC',
      });
    } else {
      await this.scheduler.unschedule(this.queue, { key: scheduleKey });
    }
    await this.workers.work(this.queue, (job) => this.handle(job));
  }

  /** Runs the recovery for a system job, when enabled. */
  public async handle(job: Job): Promise<void> {
    job.signal.throwIfAborted();
    if (job.organizationId !== null) throw new Error('The recovery requires a system job.');
    if (!this.enabled) return;
    let output: Awaited<ReturnType<RecoverDeletedOrganizations['execute']>>;
    try {
      output = await this.command.execute(job.signal);
    } catch {
      throw new Error('Deleted organization recovery did not complete.');
    }
    if (output.recorded > 0 || output.resumed > 0) {
      this.logger.log(
        { jobId: job.id, pages: output.pages, recorded: output.recorded, resumed: output.resumed },
        'Missed organization deletions recorded',
      );
    }
    if (output.reconciliation !== 'not-run') {
      this.logger.log(
        {
          jobId: job.id,
          reconciliation: output.reconciliation,
          scheduled: output.scheduled,
          released: output.released.length,
          rescheduled: output.rescheduled,
          fenced: output.fenced,
        },
        'Organization deletion stops reconciled',
      );
    }
  }
  // #endregion
}
