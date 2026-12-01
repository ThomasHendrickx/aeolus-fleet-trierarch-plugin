import type { ShipId, TrierarchReportDetails } from '@aeolus-fleet/common';
import { beforeEach, describe, expect, it } from 'vitest';

import { FLEET_ID, SHIP_ID, fakePluginFleet, memoryConnectionStore } from '../../../test/support/connection-fakes.js';
import type { GuardAssignments, ReadAssignmentGuard, ResolvedGuardSet } from './ports.js';
import { createResendGuardRules } from './resend-guard-rules.js';

const AT = new Date('2026-12-01T08:00:00.000Z');
const SILENT_AFTER_MS = 5 * 60 * 1000;
const NOW = new Date('2026-12-01T09:00:00.000Z');
const RECENTLY = new Date(NOW.getTime() - 1000);
const LONG_AGO = new Date(NOW.getTime() - SILENT_AFTER_MS - 1);
const MAC: ShipId = 'shp_01m3tbfspe96yf1rnr4ank9h2a';
const SCOUT: ShipId = 'shp_01m3tbfspe96yf1rnr4ank9h3a';
const LOOKOUT: ShipId = 'shp_01m3tbfspe96yf1rnr4ank9h3b';
const PC: ShipId = 'shp_01m3tbfspe96yf1rnr4ank9h2b';
const CONTENT_TYPE = 'application/vnd.aeolus.trierarch.guard-rules+json';

const DETAILS: TrierarchReportDetails = {
  harnesses: [{ harness: 'claude-code', options: {}, flags: [] }],
  workspaces: { repositories: ['aeolus-fleet'], folders: [] },
  caps: { ships: 2, running: 1 },
  kept: [],
  orphans: [],
  version: '0.60.0',
};
const BASE: ResolvedGuardSet = { name: 'base', repository: 'fleet/rules', commit: 'a'.repeat(40), file: 'base.yaml', floor: false, rules: { git: { deny: ['push'] } } };
/** SCOUT's rules as the trierarch is to keep them: its pinned set for settings version 3 and the fleet's grace period. */
const SCOUT_RULES = `{"fleetId":"${FLEET_ID}","pluginShipId":"${SHIP_ID}","shipId":"${SCOUT}","settingsVersion":3,"sets":[{"name":"base","repository":"fleet/rules","commit":"${'a'.repeat(40)}","file":"base.yaml","floor":false,"rules":{"git":{"deny":["push"]}}}],"oversightGraceSeconds":600}`;

let fleet: ReturnType<typeof fakePluginFleet>;
let connections: ReturnType<typeof memoryConnectionStore>;
let pinned: Map<string, readonly ResolvedGuardSet[]>;
let resent: Map<ShipId, string>;
let keys: number;
let now: Date;

beforeEach(async () => {
  fleet = fakePluginFleet();
  connections = memoryConnectionStore();
  pinned = new Map();
  resent = new Map();
  keys = 0;
  now = NOW;
  fleet.state.liveTokens.add('aeolus_ct_v1_plugin');
  await connections.save({ fleetId: FLEET_ID, shipId: SHIP_ID, name: 'trierarch-plugin', crewToken: 'aeolus_ct_v1_plugin', crewedAt: AT });
});

/** A crewed trierarch that reported the details, last seen as given. */
function aTrierarch(shipId: ShipId, at: { lastSeenAt?: Date; version?: string } = {}): void {
  fleet.state.ships.push({ shipId, name: `machine-${shipId.slice(-2)}`, type: 'trierarch', status: 'crewed', lastSeenAt: at.lastSeenAt ?? RECENTLY, model: null, crewRequest: null, labels: [] });
  fleet.state.reports.set(shipId, { state: 'idle', note: '1 of 2 running', reportedAt: RECENTLY, details: { ...DETAILS, version: at.version ?? DETAILS.version } });
}

/** The trierarch's report and last call as they are now. */
function reports(shipId: ShipId, at: { lastSeenAt: Date; version?: string }): void {
  const ship = fleet.state.ships.find((each) => each.shipId === shipId);
  if (ship !== undefined) {
    ship.lastSeenAt = at.lastSeenAt;
  }
  fleet.state.reports.set(shipId, { state: 'idle', note: '1 of 2 running', reportedAt: at.lastSeenAt, details: { ...DETAILS, version: at.version ?? DETAILS.version } });
}

/** A ship whose crew request at the settings version is assigned to the trierarch, with the rules pinned for it unless it has none. */
function aCrewedShip(shipId: ShipId, at: { assignedTo: ShipId; settingsVersion: number; sets?: readonly ResolvedGuardSet[] }): void {
  fleet.state.ships.push({
    shipId,
    name: `ship-${shipId.slice(-2)}`,
    type: 'implementer',
    status: 'crewed',
    lastSeenAt: RECENTLY,
    model: null,
    crewRequest: { settingsVersion: at.settingsVersion, requestedAt: AT, assignedTo: at.assignedTo, reason: null, startedAt: AT, givenBack: [], requestedBy: null },
    labels: [],
  });
  if (at.sets !== undefined) {
    pinned.set(`${FLEET_ID}/${shipId}/${String(at.settingsVersion)}`, at.sets);
  }
}

const readGuard: ReadAssignmentGuard = () => Promise.resolve({ floor: [], oversightGraceSeconds: 600, definitions: [], isReadFailed: false });
const guardAssignments: Pick<GuardAssignments, 'readPinnedFor'> = {
  readPinnedFor: (fleetId, requests) => {
    const results = new Map<ShipId, readonly ResolvedGuardSet[]>();
    for (const { shipId, settingsVersion } of requests) {
      const stored = pinned.get(`${fleetId}/${shipId}/${String(settingsVersion)}`);
      if (stored !== undefined) { results.set(shipId, stored); }
    }
    return Promise.resolve(results);
  },
};

const pass = () => createResendGuardRules({
  door: fleet.door,
  connections,
  guardAssignments,
  readGuard,
  keys: { next: () => `key-${String(keys++)}` },
  clock: { now: () => now },
  silentAfterMs: SILENT_AFTER_MS,
  resent,
})(FLEET_ID);

describe('re-sending pinned guard rules with the grace period', () => {
  it('sends each crewed ship its pinned rules with the grace period once the plugin starts', async () => {
    aTrierarch(MAC);
    aCrewedShip(SCOUT, { assignedTo: MAC, settingsVersion: 3, sets: [BASE] });

    await expect(pass()).resolves.toEqual({ isOk: true, value: { resent: 1 } });
    expect(fleet.state.sent).toEqual([{ shipId: MAC, contentType: CONTENT_TYPE, payload: SCOUT_RULES, idempotencyKey: 'key-0' }]);
  });

  it('sends nothing again while the trierarch reports the same version and stays in reach', async () => {
    aTrierarch(MAC);
    aCrewedShip(SCOUT, { assignedTo: MAC, settingsVersion: 3, sets: [BASE] });
    await pass();

    await expect(pass()).resolves.toEqual({ isOk: true, value: { resent: 0 } });
    expect(fleet.state.sent).toHaveLength(1);
  });

  it('sends the rules again when the trierarch reports a new version', async () => {
    aTrierarch(MAC);
    aCrewedShip(SCOUT, { assignedTo: MAC, settingsVersion: 3, sets: [BASE] });
    await pass();
    reports(MAC, { lastSeenAt: RECENTLY, version: '0.61.0' });

    await expect(pass()).resolves.toEqual({ isOk: true, value: { resent: 1 } });
    expect(fleet.state.sent.at(-1)).toEqual({ shipId: MAC, contentType: CONTENT_TYPE, payload: SCOUT_RULES, idempotencyKey: 'key-1' });
  });

  it('sends the rules again when the trierarch reconnects after being silent', async () => {
    aTrierarch(MAC);
    aCrewedShip(SCOUT, { assignedTo: MAC, settingsVersion: 3, sets: [BASE] });
    await pass();
    reports(MAC, { lastSeenAt: LONG_AGO });
    await expect(pass()).resolves.toEqual({ isOk: true, value: { resent: 0 } });
    reports(MAC, { lastSeenAt: RECENTLY });

    await expect(pass()).resolves.toEqual({ isOk: true, value: { resent: 1 } });
    expect(fleet.state.sent.map((each) => each.idempotencyKey)).toEqual(['key-0', 'key-1']);
  });

  it('sends nothing to a silent trierarch', async () => {
    aTrierarch(MAC, { lastSeenAt: LONG_AGO });
    aCrewedShip(SCOUT, { assignedTo: MAC, settingsVersion: 3, sets: [BASE] });

    await expect(pass()).resolves.toEqual({ isOk: true, value: { resent: 0 } });
    expect(fleet.state.sent).toEqual([]);
  });

  it('sends nothing for a ship with no rules pinned for its settings version', async () => {
    aTrierarch(MAC);
    aCrewedShip(LOOKOUT, { assignedTo: MAC, settingsVersion: 2 });

    await expect(pass()).resolves.toEqual({ isOk: true, value: { resent: 0 } });
    expect(fleet.state.sent).toEqual([]);
  });

  it('sends the rules again on the next pass when the fleet did not answer the send', async () => {
    aTrierarch(MAC);
    aCrewedShip(SCOUT, { assignedTo: MAC, settingsVersion: 3, sets: [BASE] });
    fleet.state.sendRefusals.set(MAC, { code: 'UNAVAILABLE', message: 'The fleet did not answer' });
    await expect(pass()).resolves.toMatchObject({ isOk: false, error: { kind: 'FLEET_UNAVAILABLE' } });
    fleet.state.sendRefusals.delete(MAC);

    await expect(pass()).resolves.toEqual({ isOk: true, value: { resent: 1 } });
    expect(fleet.state.sent).toEqual([{ shipId: MAC, contentType: CONTENT_TYPE, payload: SCOUT_RULES, idempotencyKey: 'key-1' }]);
  });

  it('forgets a silent trierarch even when the pass stops at an earlier trierarch the fleet did not answer', async () => {
    aTrierarch(MAC);
    aTrierarch(PC);
    aCrewedShip(SCOUT, { assignedTo: MAC, settingsVersion: 3, sets: [BASE] });
    aCrewedShip(LOOKOUT, { assignedTo: PC, settingsVersion: 3, sets: [BASE] });
    await pass();
    reports(PC, { lastSeenAt: LONG_AGO });
    reports(MAC, { lastSeenAt: RECENTLY, version: '0.61.0' });
    fleet.state.sendRefusals.set(MAC, { code: 'UNAVAILABLE', message: 'The fleet did not answer' });
    await expect(pass()).resolves.toMatchObject({ isOk: false, error: { kind: 'FLEET_UNAVAILABLE' } });
    fleet.state.sendRefusals.delete(MAC);
    reports(PC, { lastSeenAt: RECENTLY });

    await expect(pass()).resolves.toEqual({ isOk: true, value: { resent: 2 } });
    expect(fleet.state.sent.filter((each) => each.shipId === PC)).toHaveLength(2);
  });
});
