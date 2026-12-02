import { describe, expect, it, vi } from 'vitest';

import type { DeletedOrganizationPage } from '../../../../models/deletions/deleted-organization-page.model.js';
import type { DeletedOrganizationsSource } from '../../../../ports/outbound/organizations/deletions/deleted-organizations-source.port.js';
import { atelierNord, InMemoryOrganizationDeletions } from '../organization-deletion.fixture.js';
import { RecoverDeletedOrganizations } from './recover-deleted-organizations.use-case.js';

const studioPivot = '019a5f40-2b6d-7e1a-8c3f-5d7e9a1b3c50';
const deletedAt = new Date('2026-11-20T03:00:00Z');

function setup(pages: readonly DeletedOrganizationPage[]) {
  const work = new InMemoryOrganizationDeletions();
  const page = vi.fn<DeletedOrganizationsSource['page']>();
  for (const item of pages) page.mockResolvedValueOnce(item);
  return { work, page, recover: new RecoverDeletedOrganizations(work, { page }) };
}

describe('RecoverDeletedOrganizations', () => {
  it('records each listed tombstone with its fence and erasure, storing the cursor between pages', async () => {
    const { work, page, recover } = setup([
      { items: [{ organizationId: atelierNord, deletedAt }], nextCursor: 'cursor-1' },
      { items: [{ organizationId: studioPivot, deletedAt }], nextCursor: null },
    ]);

    await expect(recover.execute(new AbortController().signal)).resolves.toEqual({
      pages: 2,
      recorded: 2,
    });
    expect(page.mock.calls).toEqual([[null], ['cursor-1']]);
    expect(work.cursor).toBe('cursor-1');
    expect([...work.erasures]).toEqual([atelierNord, studioPivot]);
    expect(work.fences).toEqual([
      { organizationId: atelierNord, retire: true },
      { organizationId: studioPivot, retire: true },
    ]);
    expect(work.states.get(atelierNord)?.snapshot).toMatchObject({
      deletedAt,
      webhooksStopped: true,
    });
  });

  it('reads the last page again from the stored cursor without recording anything twice', async () => {
    const { work, page, recover } = setup([
      { items: [{ organizationId: atelierNord, deletedAt }], nextCursor: null },
      { items: [{ organizationId: atelierNord, deletedAt }], nextCursor: null },
    ]);
    work.cursor = 'cursor-1';

    await recover.execute(new AbortController().signal);
    await expect(recover.execute(new AbortController().signal)).resolves.toEqual({
      pages: 1,
      recorded: 0,
    });
    expect(page.mock.calls).toEqual([['cursor-1'], ['cursor-1']]);
    expect(work.fences).toHaveLength(1);
  });

  it('keeps the cursor of a page whose read failed', async () => {
    const { work, page, recover } = setup([]);
    page.mockRejectedValue(new Error('The deleted organizations export is unavailable.'));

    await expect(recover.execute(new AbortController().signal)).rejects.toThrow(
      'The deleted organizations export is unavailable.',
    );
    expect(work.cursor).toBeNull();
  });
});
