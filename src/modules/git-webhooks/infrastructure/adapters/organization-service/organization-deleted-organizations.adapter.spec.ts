import { type InternalHttpClient, ProblemException } from '@cadenway/nest-common';
import { describe, expect, it, vi } from 'vitest';

import { OrganizationDeletedOrganizations } from './organization-deleted-organizations.adapter.js';

const studioPivot = '019A5F40-2B6D-7E1A-8C3F-5D7E9A1B3C50';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function setup(response: Response | Error) {
  const fetch = vi.fn<InternalHttpClient['fetch']>();
  if (response instanceof Error) fetch.mockRejectedValue(response);
  else fetch.mockResolvedValue(response);
  return { fetch, source: new OrganizationDeletedOrganizations({ fetch }) };
}

describe('OrganizationDeletedOrganizations', () => {
  it('reads a page as the system actor of Integration, without organization', async () => {
    const { fetch, source } = setup(
      json({
        items: [
          {
            organizationId: studioPivot,
            deletedAt: '2026-11-20T03:00:00Z',
            ownerUserId: '019a5f3c-a1b2-7c3d-8e4f-5a6b7c8d9e32',
            organization: { name: 'Studio Pivot' },
          },
        ],
        nextCursor: 'cursor-2',
      }),
    );

    await expect(source.page('cursor-1')).resolves.toEqual({
      items: [
        { organizationId: studioPivot.toLowerCase(), deletedAt: new Date('2026-11-20T03:00:00Z') },
      ],
      nextCursor: 'cursor-2',
    });
    const [path, init] = fetch.mock.calls[0] ?? [];
    expect(path).toBe('/internal/v1/deleted-organizations?limit=100&cursor=cursor-1');
    expect(init?.claims).toEqual({
      organizationId: null,
      actor: { type: 'system', id: 'integration-service' },
      scopes: [],
    });
  });

  it('asks for the first page without cursor', async () => {
    const { fetch, source } = setup(json({ items: [], nextCursor: null }));

    await expect(source.page(null)).resolves.toEqual({ items: [], nextCursor: null });
    expect(fetch.mock.calls[0]?.[0]).toBe('/internal/v1/deleted-organizations?limit=100');
  });

  it('answers cursor-rejected when organization-service refuses a stored cursor', async () => {
    const invalid = new ProblemException({ status: 400, code: 'request.invalid' });
    const { source } = setup(invalid);

    await expect(source.page('stale')).resolves.toBe('cursor-rejected');
    await expect(source.page(null)).rejects.toThrow(
      /^The deleted organizations export is unavailable\.$/u,
    );
  });

  it.each([
    ['a refused call', new Error('upstream.unauthorized with private details')],
    ['a body outside the contract', json({ items: [{ organizationId: 'private' }] })],
    ['another media type', new Response('{}', { status: 200 })],
  ])('fails with a fixed message on %s', async (_case, response) => {
    const { source } = setup(response);

    await expect(source.page(null)).rejects.toThrow(
      /^The deleted organizations export is unavailable\.$/u,
    );
  });
});
