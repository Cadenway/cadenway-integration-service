import type { Job, JobScheduler, JobWorkerRegistry } from '@cadenway/nest-jobs/runtime';
import { describe, expect, it, vi } from 'vitest';

import type { RecoverDeletedOrganizations } from '../../../../application/use-cases/commands/deletions/recover-deleted-organizations/recover-deleted-organizations.use-case.js';
import { RecoverDeletedOrganizationsJobHandler } from './recover-deleted-organizations.handler.js';

const queue = 'integration.recover-deleted-organizations';

function setup(enabled: boolean) {
  const work = vi.fn<JobWorkerRegistry['work']>().mockResolvedValue(undefined);
  const schedule = vi.fn<JobScheduler['schedule']>().mockResolvedValue(undefined);
  const unschedule = vi.fn<JobScheduler['unschedule']>().mockResolvedValue(undefined);
  const execute = vi.fn<RecoverDeletedOrganizations['execute']>().mockResolvedValue({
    resumed: 0,
    pages: 1,
    recorded: 0,
    reconciliation: 'not-run',
    scheduled: 0,
    released: [],
    rescheduled: 0,
    fenced: 0,
  });
  const handler = new RecoverDeletedOrganizationsJobHandler(
    { work },
    { schedule, unschedule },
    { execute },
    queue,
    enabled,
  );
  const job: Job = {
    id: '019a700b-1a2b-7c3d-8e4f-5a6b7c8d9e02',
    organizationId: null,
    queue,
    payload: null,
    attempt: 1,
    signal: new AbortController().signal,
  };
  return { handler, work, schedule, unschedule, execute, job };
}

describe('RecoverDeletedOrganizationsJobHandler', () => {
  it('schedules the recovery every ten minutes and runs it for a system job', async () => {
    const { handler, work, schedule, unschedule, execute, job } = setup(true);

    await handler.onApplicationBootstrap();
    expect(schedule).toHaveBeenCalledExactlyOnceWith(queue, '*/10 * * * *', {
      key: 'every-ten-minutes',
      timeZone: 'UTC',
    });
    expect(unschedule).not.toHaveBeenCalled();
    expect(work.mock.calls[0]?.[0]).toBe(queue);

    await handler.handle(job);
    expect(execute).toHaveBeenCalledExactlyOnceWith(job.signal);
  });

  it('removes the schedule and drains queued jobs without work while disabled', async () => {
    const { handler, work, schedule, unschedule, execute, job } = setup(false);

    await handler.onApplicationBootstrap();
    expect(unschedule).toHaveBeenCalledExactlyOnceWith(queue, { key: 'every-ten-minutes' });
    expect(schedule).not.toHaveBeenCalled();
    expect(work).toHaveBeenCalledTimes(1);

    await handler.handle(job);
    expect(execute).not.toHaveBeenCalled();
  });

  it('refuses a tenant job and hides the failure of a run', async () => {
    const { handler, execute, job } = setup(true);

    await expect(
      handler.handle({ ...job, organizationId: '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b2f' }),
    ).rejects.toThrow('The recovery requires a system job.');
    execute.mockRejectedValue(new Error('private upstream details'));
    await expect(handler.handle(job)).rejects.toThrow(
      /^Deleted organization recovery did not complete\.$/u,
    );
  });
});
