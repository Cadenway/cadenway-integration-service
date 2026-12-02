import { type InternalHttpClient, ProblemException } from '@cadenway/nest-common';
import { describe, expect, it, vi } from 'vitest';

import { OrganizationDeletionStatesAdapter } from './organization-deletion-states.adapter.js';

const atelierNord = '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b2f';
const studioPivot = '019a5f40-2b6d-7e1a-8c3f-5d7e9a1b3c50';
const archived = '019a5f41-3c7e-7f2b-9d4a-6e8f0a2b4c61';
const unknown = '019a5f42-4d8f-7a3c-8e5b-7f9a1b3c5d72';
const deletionId = '019a7a10-2b3c-7d4e-8f5a-6b7c8d9e0f11';
const systemClaims = {
  organizationId: null,
  actor: { type: 'system', id: 'integration-service' },
  scopes: [],
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function setup(response: Response | Error) {
  const fetch = vi.fn<InternalHttpClient['fetch']>();
  if (response instanceof Error) fetch.mockRejectedValue(response);
  else fetch.mockResolvedValue(response);
  return { fetch, adapter: new OrganizationDeletionStatesAdapter({ fetch }) };
}

describe('OrganizationDeletionStatesAdapter', () => {
  it('reads a page of pending deletions as the system actor, with its cursor and the largest page', async () => {
    const { fetch, adapter } = setup(
      json({
        items: [
          {
            organizationId: atelierNord.toUpperCase(),
            deletionSequence: 3,
            deletionId,
            deleteAt: '2027-01-01T10:00:00Z',
          },
        ],
        nextCursor: 'cursor-2',
      }),
    );

    await expect(adapter.page('cursor-1')).resolves.toEqual({
      items: [
        {
          organizationId: atelierNord,
          deletionSequence: 3,
          deleteAt: new Date('2027-01-01T10:00:00Z'),
        },
      ],
      nextCursor: 'cursor-2',
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      '/internal/v1/pending-organization-deletions?limit=100&cursor=cursor-1',
      { method: 'GET', headers: { accept: 'application/json' }, claims: systemClaims },
    );
  });

  it('maps each state of the lookup, sent as a validated read body', async () => {
    const { fetch, adapter } = setup(
      json({
        items: [
          {
            organizationId: atelierNord,
            status: 'active',
            deletionSequence: 4,
            pendingDeletion: null,
          },
          {
            organizationId: studioPivot,
            status: 'pending-deletion',
            deletionSequence: 5,
            pendingDeletion: { deletionId, deleteAt: '2027-01-15T10:00:00Z' },
          },
          {
            organizationId: archived,
            status: 'deleted',
            deletionSequence: null,
            pendingDeletion: null,
          },
        ],
        unknown: [unknown.toUpperCase()],
      }),
    );
    const ids = [atelierNord, studioPivot, archived, unknown];

    await expect(adapter.lookup(ids)).resolves.toEqual({
      items: [
        { organizationId: atelierNord, state: { status: 'active', sequence: 4 } },
        {
          organizationId: studioPivot,
          state: {
            status: 'pending-deletion',
            sequence: 5,
            deleteAt: new Date('2027-01-15T10:00:00Z'),
          },
        },
        { organizationId: archived, state: { status: 'deleted', sequence: null } },
      ],
      unknown: [unknown],
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      '/internal/v1/organization-deletion-states/lookup',
      {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ organizationIds: ids }),
        claims: systemClaims,
      },
    );
  });

  it('fails both reads with a fixed message on an invalid answer', async () => {
    const { adapter } = setup(json({ items: 'invalid' }));
    await expect(adapter.lookup([atelierNord])).rejects.toThrow(
      'The organization deletion states lookup is unavailable.',
    );
    await expect(adapter.page(null)).rejects.toThrow(
      'The pending organization deletions export is unavailable.',
    );
  });

  it.each([
    new ProblemException({ status: 404, code: 'request.not-found' }),
    new ProblemException({ status: 503, code: 'organization.unavailable' }),
  ])('fails both reads on an upstream problem %#, hiding its details', async (problem) => {
    const { adapter } = setup(problem);
    await expect(adapter.page('cursor-1')).rejects.toThrow(
      'The pending organization deletions export is unavailable.',
    );
    await expect(adapter.lookup([atelierNord])).rejects.toThrow(
      'The organization deletion states lookup is unavailable.',
    );
  });

  it('answers cursor-rejected when the export refuses a stored cursor, and fails without one', async () => {
    const { adapter } = setup(new ProblemException({ status: 400, code: 'request.invalid' }));
    await expect(adapter.page('expired')).resolves.toBe('cursor-rejected');
    await expect(adapter.page(null)).rejects.toThrow(
      'The pending organization deletions export is unavailable.',
    );
    await expect(adapter.lookup([atelierNord])).rejects.toThrow(
      'The organization deletion states lookup is unavailable.',
    );
  });

  it('refuses a lookup body the contract refuses before calling', async () => {
    const { fetch, adapter } = setup(json({ items: [], unknown: [] }));
    await expect(adapter.lookup(['not-a-uuid'])).rejects.toThrow(
      'The organization deletion states lookup is unavailable.',
    );
    expect(fetch).not.toHaveBeenCalled();
  });
});
