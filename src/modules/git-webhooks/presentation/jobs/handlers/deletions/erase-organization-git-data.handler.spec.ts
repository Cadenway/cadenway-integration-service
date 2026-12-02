import type { Job, JobWorkerRegistry } from '@cadenway/nest-jobs/runtime';
import { describe, expect, it, vi } from 'vitest';

import type { EraseOrganizationGitData } from '../../../../application/use-cases/commands/deletions/erase-organization-git-data/erase-organization-git-data.use-case.js';
import { EraseOrganizationGitDataJobHandler } from './erase-organization-git-data.handler.js';

const queue = 'integration.erase-organization';
const atelierNord = '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b2f';

function setup() {
  const work = vi.fn<JobWorkerRegistry['work']>().mockResolvedValue(undefined);
  const execute = vi
    .fn<EraseOrganizationGitData['execute']>()
    .mockResolvedValue({ outcome: 'erased', batches: 2, rows: 501 });
  const controller = new AbortController();
  const handler = new EraseOrganizationGitDataJobHandler({ work }, { execute }, queue);
  const job: Job = {
    id: '019a700b-1a2b-7c3d-8e4f-5a6b7c8d9e02',
    organizationId: atelierNord.toUpperCase(),
    queue,
    payload: null,
    attempt: 1,
    signal: controller.signal,
  };
  return { handler, work, execute, job, controller };
}

describe('EraseOrganizationGitDataJobHandler', () => {
  it('erases the organization of the queue envelope', async () => {
    const { handler, work, execute, job } = setup();
    await handler.onApplicationBootstrap();
    const registration = work.mock.calls[0];
    if (registration === undefined) throw new Error('Missing erasure worker.');
    expect(registration[0]).toBe(queue);

    await registration[1](job);
    expect(execute).toHaveBeenCalledExactlyOnceWith({
      organizationId: atelierNord,
      signal: job.signal,
    });
  });

  it('refuses a system job and hides the failure of a run', async () => {
    const { handler, execute, job } = setup();

    await expect(handler.handle({ ...job, organizationId: null })).rejects.toThrow(
      'Organization erasure job has an invalid envelope.',
    );
    execute.mockRejectedValue(new Error('private database diagnostics'));
    await expect(handler.handle(job)).rejects.toThrow(/^Organization erasure did not complete\.$/u);
  });

  it('fails a run that waits for live Git jobs, so the queue retries it', async () => {
    const { handler, execute, job } = setup();
    execute.mockResolvedValue({ outcome: 'waiting', batches: 0, rows: 0 });

    await expect(handler.handle(job)).rejects.toThrow(
      /^Organization erasure waits for live Git jobs\.$/u,
    );
  });

  it('starts no erasure once the job expired', async () => {
    const { handler, execute, job, controller } = setup();
    controller.abort(new Error('expired attempt'));

    await expect(handler.handle(job)).rejects.toThrow('expired attempt');
    expect(execute).not.toHaveBeenCalled();
  });
});
