import { OrganizationDeletion } from '../../../../domain/aggregates/deletions/organization-deletion.aggregate.js';
import type { OrganizationDeletionStore } from '../../../models/deletions/organization-deletion-store.model.js';
import type { OrganizationDeletionUnitOfWork } from '../../../ports/outbound/transactions/deletions/organization-deletion-unit-of-work.port.js';

/** Atelier Nord, the organization of the mockup. */
export const atelierNord = '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b2f';

/** In-memory deletion states, receiver fences and erasure jobs with transactional rollback. */
export class InMemoryOrganizationDeletions implements OrganizationDeletionUnitOfWork {
  // #region Properties
  /** Committed states by organization. */
  public readonly states = new Map<string, OrganizationDeletion>();

  /** Receiver fences taken, per organization, with `retire` when they were disabled. */
  public readonly fences: { readonly organizationId: string; readonly retire: boolean }[] = [];

  /** Organizations whose erasure job is queued, at most once each. */
  public readonly erasures = new Set<string>();

  /** Stored recovery cursor. */
  public cursor: string | null = null;
  // #endregion

  // #region Methods
  /** Runs the work, keeping its writes only when it succeeds. */
  public async inTenant<T>(
    organizationId: string,
    work: (store: OrganizationDeletionStore) => Promise<T>,
  ): Promise<T> {
    let state = this.states.get(organizationId) ?? OrganizationDeletion.initial(organizationId);
    const fences: { readonly organizationId: string; readonly retire: boolean }[] = [];
    const pending = { erasure: false };
    const result = await work({
      find: () => Promise.resolve(state),
      lock: () => Promise.resolve(state),
      save: (next) => {
        state = next;
        return Promise.resolve();
      },
      fenceReceivers: (retire) => {
        fences.push({ organizationId, retire });
        return Promise.resolve();
      },
      enqueueErasure: () => {
        pending.erasure = !this.erasures.has(organizationId);
        return Promise.resolve(pending.erasure);
      },
    });
    this.states.set(organizationId, state);
    this.fences.push(...fences);
    if (pending.erasure) this.erasures.add(organizationId);
    return result;
  }

  /** Reads the stored cursor. */
  public readRecoveryCursor(): Promise<string | null> {
    return Promise.resolve(this.cursor);
  }

  /** Stores the cursor. */
  public saveRecoveryCursor(cursor: string): Promise<void> {
    this.cursor = cursor;
    return Promise.resolve();
  }
  // #endregion
}
