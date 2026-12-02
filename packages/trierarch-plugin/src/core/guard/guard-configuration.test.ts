import { describe, expect, it } from 'vitest';

import type { GuardReplacement } from './guard-configuration.js';
import { replaceGuardConfiguration, EMPTY_GUARD_CONFIGURATION } from './guard-configuration.js';

const repository = { repository: 'fleet/rules', folder: 'guard', access: 'private' } as const;
const replacement = { expectedVersion: 0, repositories: [repository], floor: ['missing'], oversightGraceSeconds: 600, secrets: ['fleet/rules'], secretValues: { 'fleet/rules': 'test-token' } };

describe('replacing the guard configuration', () => {
  it('starts a fleet at a grace period of 900 seconds, between 30 seconds and one day', () => {
    expect(EMPTY_GUARD_CONFIGURATION.oversightGraceSeconds).toBe(900);
    expect(replaceGuardConfiguration(EMPTY_GUARD_CONFIGURATION, { ...replacement, oversightGraceSeconds: 30 })).toMatchObject({ isOk: true, value: { oversightGraceSeconds: 30 } });
    expect(replaceGuardConfiguration(EMPTY_GUARD_CONFIGURATION, { ...replacement, oversightGraceSeconds: 86400 })).toMatchObject({ isOk: true, value: { oversightGraceSeconds: 86400 } });
  });

  it('moves one version and retains private tokens by repository without requiring the floor to be offered', () => {
    const first = replaceGuardConfiguration(EMPTY_GUARD_CONFIGURATION, replacement);
    expect(first).toEqual({ isOk: true, value: { version: 1, repositories: [repository], floor: ['missing'], oversightGraceSeconds: 600, secrets: [{ name: 'fleet/rules', value: 'test-token' }] } });
    if (!first.isOk) { return; }
    expect(replaceGuardConfiguration(first.value, { ...replacement, expectedVersion: 1, secretValues: {} })).toEqual({ isOk: true, value: { ...first.value, version: 2 } });
  });

  it('refuses a stale version', () => {
    expect(replaceGuardConfiguration(EMPTY_GUARD_CONFIGURATION, { ...replacement, expectedVersion: 1 })).toMatchObject({ isOk: false, error: { kind: 'VERSION_CONFLICT' } });
  });

  it.each<Partial<GuardReplacement>>([
    { secrets: [], secretValues: {} },
    { secrets: ['fleet/rules'], secretValues: {} },
    { secrets: ['fleet/rules'], secretValues: { 'fleet/rules': '' } },
    { secrets: ['fleet/rules'], secretValues: { 'fleet/rules': 'bad\nvalue' } },
    { secrets: ['fleet/rules', 'fleet/rules'] },
    { secrets: ['fleet/other'] },
    { secretValues: { 'fleet/other': 'value' } },
    { repositories: [{ ...repository, access: 'public' }] },
    { repositories: [repository, repository] },
    { repositories: [{ ...repository, repository: 'https://user:token@host/repo' }] },
    { repositories: [{ ...repository, folder: '../guard' }] },
    { repositories: [{ ...repository, folder: '/guard' }] },
    { floor: ['Bad Name'] },
    { floor: ['base', 'base'] },
    { oversightGraceSeconds: 29 },
    { oversightGraceSeconds: 86401 },
    { oversightGraceSeconds: 90.5 },
  ])('refuses invalid configuration without including token values: %j', (change) => {
    const result = replaceGuardConfiguration(EMPTY_GUARD_CONFIGURATION, { ...replacement, ...change });
    expect(result).toMatchObject({ isOk: false, error: { kind: 'INVALID_CONFIGURATION' } });
    expect(JSON.stringify(result)).not.toContain('test-token');
  });

  it('removes tokens when their private repository is removed', () => {
    const current = { version: 1, repositories: [repository], floor: [], oversightGraceSeconds: 900, secrets: [{ name: 'fleet/rules', value: 'test-token' }] };
    expect(replaceGuardConfiguration(current, { expectedVersion: 1, repositories: [], floor: [], oversightGraceSeconds: 900, secrets: [], secretValues: {} })).toEqual({ isOk: true, value: { version: 2, repositories: [], floor: [], oversightGraceSeconds: 900, secrets: [] } });
  });

  it('keeps the stored grace period when the replacement states none', () => {
    const current = { version: 1, repositories: [repository], floor: [], oversightGraceSeconds: 1200, secrets: [{ name: 'fleet/rules', value: 'test-token' }] };
    const { expectedVersion, repositories, floor, secrets, secretValues } = replacement;
    expect(replaceGuardConfiguration(current, { expectedVersion: expectedVersion + 1, repositories, floor, secrets, secretValues })).toMatchObject({ isOk: true, value: { version: 2, oversightGraceSeconds: 1200 } });
  });
});
