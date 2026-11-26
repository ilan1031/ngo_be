import { describe, expect, it } from 'vitest';
import { upgradePermissions } from '../../src/lib/access.js';
import { ROLE_DEFAULTS } from '../../src/lib/auth/permissions.js';

describe('permission choices saved before the new switches', () => {
  it('keeps the dashboard, tasks and check-in someone already had', () => {
    const upgraded = upgradePermissions(['dashboard.view', 'checkin.view', 'dropdowns.view', 'dropdowns.edit']);
    for (const key of ['dashboard.create', 'dashboard.delete', 'dashboard.card.checklist', 'checkin.create', 'checkin.delete', 'dropdowns.create', 'dropdowns.delete']) {
      expect(upgraded, key).toContain(key);
    }
  });

  it('adds nothing for pages that were never granted', () => {
    expect(upgradePermissions(['projects.view'])).toEqual(['projects.view']);
    expect(upgradePermissions(['events.view', 'events.edit'])).not.toContain('calendar.edit');
  });

  it('never opens the Organizations page by itself', () => {
    expect(ROLE_DEFAULTS['Org Admin']).not.toContain('organizations.view');
    expect(ROLE_DEFAULTS['Org Admin']).not.toContain('organizations.edit');
    expect(upgradePermissions(['admin.view', 'admin.edit'])).not.toContain('organizations.view');
  });
});
