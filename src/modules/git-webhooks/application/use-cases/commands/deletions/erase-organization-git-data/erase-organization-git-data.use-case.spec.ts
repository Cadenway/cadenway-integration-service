import { describe, expect, it, vi } from 'vitest';

import type { OrganizationErasureBatch } from '../../../../models/deletions/organization-erasure-batch.model.js';
import type { OrganizationDataEraser } from '../../../../ports/outbound/persistence/deletions/organization-data-eraser.port.js';
import { ApplyOrganizationDeletionEvent } from '../apply-organization-deletion-event/apply-organization-deletion-event.use-case.js';
import { atelierNord, InMemoryOrganizationDeletions } from '../organization-deletion.fixture.js';
import { EraseOrganizationGitData } from './erase-organization-git-data.use-case.js';

const erasedAt = new Date('2027-01-01T10:05:00Z');

function setup(batches: readonly OrganizationErasureBatch[]) {
  const work = new InMemoryOrganizationDeletions();
  const eraseBatch = vi.fn<OrganizationDataEraser['eraseBatch']>();
  for (const batch of batches) eraseBatch.mockResolvedValueOnce(batch);
  eraseBatch.mockResolvedValue({ outcome: 'none-left' });
  const hasLiveJobs = vi.fn<OrganizationDataEraser['hasLiveJobs']>().mockResolvedValue(false);
  const report = vi.fn<(organizationId: string) => void>();
  const erase = new EraseOrganizationGitData(
    work,
    { eraseBatch, hasLiveJobs },
    { report },
    () => erasedAt,
  );
  const deleteOrganization = () =>
    new ApplyOrganizationDeletionEvent(work).execute({
      kind: 'deleted',
      organizationId: atelierNord,
      deletionSequence: 2,
      occurredAt: new Date('2027-01-01T10:00:00Z'),
      deleteAt: null,
    });
  return { work, erase, eraseBatch, hasLiveJobs, report, deleteOrganization };
}

describe('EraseOrganizationGitData', () => {
  it('erases nothing for an organization without tombstone', async () => {
    const { erase, eraseBatch } = setup([]);

    await expect(
      erase.execute({ organizationId: atelierNord, signal: new AbortController().signal }),
    ).resolves.toEqual({ outcome: 'not-deleted' });
    expect(eraseBatch).not.toHaveBeenCalled();
  });

  it('runs batches until nothing is left, then records the end and reports the receivers once', async () => {
    const { work, erase, report, deleteOrganization } = setup([
      { outcome: 'erased', table: 'git_links', rows: 500 },
      { outcome: 'erased', table: 'git_links', rows: 12 },
      { outcome: 'erased', table: 'git_webhook_receivers', rows: 1 },
    ]);
    await deleteOrganization();
    const signal = new AbortController().signal;

    await expect(erase.execute({ organizationId: atelierNord, signal })).resolves.toEqual({
      outcome: 'erased',
      batches: 3,
      rows: 513,
    });
    expect(work.states.get(atelierNord)?.snapshot.erasedAt).toEqual(erasedAt);
    expect(report).toHaveBeenCalledTimes(1);

    await expect(erase.execute({ organizationId: atelierNord, signal })).resolves.toEqual({
      outcome: 'erased',
      batches: 0,
      rows: 0,
    });
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('waits for the live Git jobs of the organization, then erases what they left', async () => {
    const { work, erase, eraseBatch, hasLiveJobs, report, deleteOrganization } = setup([
      { outcome: 'erased', table: 'git_links', rows: 20 },
    ]);
    await deleteOrganization();
    hasLiveJobs.mockResolvedValueOnce(true);
    const signal = new AbortController().signal;

    await expect(erase.execute({ organizationId: atelierNord, signal })).resolves.toEqual({
      outcome: 'waiting',
      batches: 1,
      rows: 20,
    });
    expect(work.states.get(atelierNord)?.snapshot.erasedAt).toBeNull();
    expect(report).not.toHaveBeenCalled();

    eraseBatch
      .mockResolvedValueOnce({ outcome: 'none-left' })
      .mockResolvedValueOnce({ outcome: 'erased', table: 'git_dispatch_claims', rows: 1 });
    await expect(erase.execute({ organizationId: atelierNord, signal })).resolves.toEqual({
      outcome: 'erased',
      batches: 1,
      rows: 1,
    });
    expect(work.states.get(atelierNord)?.snapshot.erasedAt).toEqual(erasedAt);
  });

  it('starts no batch once its signal aborted and resumes from what is left', async () => {
    const { work, erase, eraseBatch, deleteOrganization } = setup([]);
    await deleteOrganization();
    const controller = new AbortController();
    eraseBatch.mockImplementationOnce(() => {
      controller.abort(new Error('expired attempt'));
      return Promise.resolve({ outcome: 'erased', table: 'git_links', rows: 500 });
    });

    await expect(
      erase.execute({ organizationId: atelierNord, signal: controller.signal }),
    ).rejects.toThrow('expired attempt');
    expect(work.states.get(atelierNord)?.snapshot.erasedAt).toBeNull();

    eraseBatch.mockResolvedValueOnce({ outcome: 'erased', table: 'git_links', rows: 500 });
    await expect(
      erase.execute({ organizationId: atelierNord, signal: new AbortController().signal }),
    ).resolves.toEqual({ outcome: 'erased', batches: 1, rows: 500 });
  });
});
