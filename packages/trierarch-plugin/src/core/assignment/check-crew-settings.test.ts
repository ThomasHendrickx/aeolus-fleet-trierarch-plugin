import type { ShipId, TrierarchReportDetails } from '@aeolus-fleet/common';
import { beforeEach, describe, expect, it } from 'vitest';

import { FLEET_ID, SHIP_ID, fakePluginFleet, memoryConnectionStore } from '../../../test/support/connection-fakes.js';
import { memoryMcpConfigurations } from '../../../test/support/memory-mcp-configurations.js';
import { memoryMcpDeliveries } from '../../../test/support/memory-mcp-deliveries.js';
import { memoryEnabledModels } from '../../../test/support/memory-models.js';
import { createCheckCrewSettings } from './check-crew-settings.js';

const AT = new Date('2026-10-07T09:00:00.000Z');
const SILENT_AFTER_MS = 5 * 60 * 1000;
const NOW = new Date('2026-10-07T10:00:00.000Z');
const RECENTLY = new Date(NOW.getTime() - 1000);
const LONG_AGO = new Date(NOW.getTime() - SILENT_AFTER_MS - 1);
const MAC: ShipId = 'shp_01m3tbfspe96yf1rnr4ank9h2a';
const SCOUT: ShipId = 'shp_01m3tbfspe96yf1rnr4ank9h3a';

const DETAILS: TrierarchReportDetails = {
  harnesses: [{ harness: 'claude-code', options: {}, flags: [] }],
  workspaces: { repositories: ['aeolus-fleet'], folders: [] },
  caps: { ships: 1, running: 1 },
  kept: [],
  orphans: [],
  version: '0.19.0',
};
const SETTINGS = { harness: 'claude-code', workspace: { kind: 'repositories', main: { repository: 'aeolus-fleet' }, subRepositories: [] }, options: {} };

let fleet: ReturnType<typeof fakePluginFleet>;
let connections: ReturnType<typeof memoryConnectionStore>;
let models: ReturnType<typeof memoryEnabledModels>;
let deliveries: ReturnType<typeof memoryMcpDeliveries>;

beforeEach(async () => {
  fleet = fakePluginFleet();
  connections = memoryConnectionStore();
  models = memoryEnabledModels();
  deliveries = memoryMcpDeliveries();
  fleet.state.liveTokens.add('aeolus_ct_v1_plugin');
  await connections.save({ fleetId: FLEET_ID, shipId: SHIP_ID, name: 'trierarch-plugin', crewToken: 'aeolus_ct_v1_plugin', crewedAt: AT });
});

function aTrierarch(shipId: ShipId, { lastSeenAt = RECENTLY, details = DETAILS }: { lastSeenAt?: Date; details?: TrierarchReportDetails } = {}): void {
  fleet.state.ships.push({ shipId, name: 'trierarch-mac', type: 'trierarch', status: 'crewed', lastSeenAt, model: null, crewRequest: null, labels: [] });
  fleet.state.reports.set(shipId, { state: 'idle', note: null, reportedAt: lastSeenAt, details });
}

const check = (settings: unknown, isReadFailed = false) =>
  createCheckCrewSettings({ readGuard: () => Promise.resolve({ floor: [], oversightGraceSeconds: 900, definitions: [], isReadFailed }), door: fleet.door, connections, models, configurations: memoryMcpConfigurations(), deliveries, clock: { now: () => NOW }, silentAfterMs: SILENT_AFTER_MS })(FLEET_ID, settings);

it('blocks crew request creation when the rule sets could not be read', async () => {
  aTrierarch(MAC);

  await expect(check(SETTINGS, true)).resolves.toMatchObject({ isOk: false, error: { kind: 'FLEET_UNAVAILABLE' } });
});

describe("checking crew settings naming an MCP server (the fleet crew MCP design, section 5)", () => {
  const MAC_KEY = `${'mac'.padEnd(43, 'A')}=`;
  const GRAPH_DETAILS: TrierarchReportDetails = { ...DETAILS, harnesses: [{ harness: 'claude-code', options: {}, flags: [], mcpServers: ['company-graph'] }], sealingKey: { scheme: 'nacl-sealed-box', publicKey: MAC_KEY } };
  const NAMING_GRAPH = { ...SETTINGS, mcpServers: ['company-graph'] };

  it("fits on a trierarch that confirmed the fleet's current version for its key", async () => {
    aTrierarch(MAC, { details: GRAPH_DETAILS });
    await deliveries.recordApplied(FLEET_ID, { trierarchShipId: MAC, applied: { version: 0, publicKey: MAC_KEY } });

    await expect(check(NAMING_GRAPH)).resolves.toEqual({ isOk: true, value: { kind: 'fits' } });
  });

  it('refuses the field mcpServers while the trierarch offering it confirmed nothing', async () => {
    aTrierarch(MAC, { details: GRAPH_DETAILS });

    await expect(check(NAMING_GRAPH)).resolves.toEqual({ isOk: true, value: { kind: 'refused', field: 'mcpServers', reason: 'no trierarch offering claude-code offers MCP server company-graph' } });
  });
});

describe('checking crew settings against the fleet’s trierarchs (#245)', () => {
  it('fits on a trierarch that offers them and has room', async () => {
    aTrierarch(MAC);

    await expect(check(SETTINGS)).resolves.toEqual({ isOk: true, value: { kind: 'fits' } });
  });

  it("refuses a model the fleet did not enable with the field options and placement's reason (model governance, M4)", async () => {
    aTrierarch(MAC);
    await models.enable(FLEET_ID, 'claude-sonnet-5-5');

    await expect(check({ ...SETTINGS, options: { model: 'claude-opus-5-5' } })).resolves.toEqual({
      isOk: true,
      value: { kind: 'refused', field: 'options', reason: 'model not available: claude-opus-5-5' },
    });
  });

  it('names the field no trierarch offers', async () => {
    aTrierarch(MAC);

    await expect(check({ ...SETTINGS, harness: 'codex' })).resolves.toMatchObject({ isOk: true, value: { kind: 'refused', field: 'harness' } });
  });

  it('says there is no room once the requests assigned to the trierarch fill it', async () => {
    aTrierarch(MAC);
    fleet.state.ships.push({ shipId: SCOUT, name: 'scout', type: 'implementer', status: 'crewed', lastSeenAt: null, model: null, crewRequest: { settingsVersion: 1, requestedAt: AT, assignedTo: MAC, reason: null, startedAt: null, givenBack: [], requestedBy: null }, labels: [] });

    await expect(check(SETTINGS)).resolves.toMatchObject({ isOk: true, value: { kind: 'noRoom' } });
  });

  it('leaves out a silent trierarch, as assignment does', async () => {
    aTrierarch(MAC, { lastSeenAt: LONG_AGO });

    await expect(check(SETTINGS)).resolves.toEqual({ isOk: true, value: { kind: 'noRoom', reason: 'no trierarch reports yet' } });
  });

  it('is refused while the trierarch plugin is not connected to the fleet', async () => {
    await connections.drop(FLEET_ID);

    await expect(check(SETTINGS)).resolves.toMatchObject({ isOk: false, error: { kind: 'NOT_CONNECTED' } });
  });
});
