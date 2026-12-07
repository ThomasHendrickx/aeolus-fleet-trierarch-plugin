import type { DeliveryId, ShipId } from '@aeolus-fleet/common';
import { beforeEach, describe, expect, it } from 'vitest';

import { FLEET_ID, SHIP_ID, fakePluginFleet, memoryConnectionStore } from '../../../test/support/connection-fakes.js';
import { recordingUsageHistory } from '../../../test/support/memory-usage.js';
import type { ReadAssignmentGuard } from '../assignment/ports.js';
import { createAnswerPings } from '../connection/answer-pings.js';
import type { PluginCrew, PluginDelivery, PluginInbox } from '../connection/ports.js';
import { err, ok } from '../shared/result.js';
import { createKeepUsage } from '../usage/keep-usage.js';
import { createAnswerRuleSetsAsks, RULE_SETS_ASK_CONTENT_TYPE, RULE_SETS_CONTENT_TYPE } from './answer-rule-sets-asks.js';

// The rule sets ask (#131): any ship asks the plugin's ship, which answers as a
// reply with the names the fleet's catalogue offers, sorted, never the rules.

const AT = new Date('2026-12-07T08:00:00.000Z');
const ASKER: ShipId = 'shp_01m3tbfspe96yf1rnr4ank9h4a';
const ASK: PluginDelivery = {
  deliveryId: 'dlv_01m3tbfspe96yf1rnr4ank9ask',
  messageId: 'msg_01m3tbfspe96yf1rnr4ank9ask',
  contentType: RULE_SETS_ASK_CONTENT_TYPE,
  senderShipId: ASKER,
  senderType: 'implementer', senderStatus: 'crewed',
  payload: '{}',
};
const CREW: PluginCrew = { fleetId: FLEET_ID, shipId: SHIP_ID, name: 'trierarch-plugin', crewToken: 'aeolus_ct_v1_plugin', crewedAt: AT };

const aDefinition = (name: string) => ({ name, repository: 'fleet/rules', commit: 'commit-one', file: `guard/${name}.yaml`, rules: { tools: { deny: ['web'] } } });

let fleet: ReturnType<typeof fakePluginFleet>;
let names: string[];
let isReadFailed: boolean;
let isDatabaseFailing: boolean;

const readGuard: ReadAssignmentGuard = () =>
  isDatabaseFailing
    ? Promise.reject(new Error('the database does not answer'))
    : Promise.resolve({ floor: [], oversightGraceSeconds: 900, definitions: names.map(aDefinition), isReadFailed });

beforeEach(() => {
  fleet = fakePluginFleet();
  fleet.state.liveTokens.add(CREW.crewToken);
  names = [];
  isReadFailed = false;
  isDatabaseFailing = false;
});

const answerAsk = (isServed = true) => createAnswerRuleSetsAsks({ door: fleet.door, readGuard, isServed: () => Promise.resolve(isServed) });
const answer = (delivery: PluginDelivery = ASK, isServed = true) => answerAsk(isServed)(CREW, delivery);
const replies = () => fleet.state.sent.map(({ payload }) => payload);

describe('the plugin answers a ship asking for the rule sets', () => {
  it('uses the content types of the design', () => {
    expect([RULE_SETS_ASK_CONTENT_TYPE, RULE_SETS_CONTENT_TYPE]).toEqual(['application/vnd.aeolus.trierarch.rule-sets-ask+json', 'application/vnd.aeolus.trierarch.rule-sets+json']);
  });

  it('replies to the ask with the names the catalogue offers, sorted, and no rules', async () => {
    names = ['reviewer', 'base'];

    await expect(answer()).resolves.toEqual({ kind: 'answered' });
    expect(fleet.state.sent).toEqual([
      {
        shipId: ASKER,
        contentType: RULE_SETS_CONTENT_TYPE,
        payload: '{"sets":["base","reviewer"],"readFailed":false}',
        idempotencyKey: 'trierarch-plugin:rule-sets:msg_01m3tbfspe96yf1rnr4ank9ask',
        inReplyTo: ASK.messageId,
      },
    ]);
  });

  it('replies with an empty list when the catalogue offers none', async () => {
    await answer();

    expect(replies()).toEqual(['{"sets":[],"readFailed":false}']);
  });

  it('replies that the read failed, with no names, when the catalogue could not be read', async () => {
    names = ['base'];
    isReadFailed = true;

    await expect(answer()).resolves.toEqual({ kind: 'answered' });
    expect(replies()).toEqual(['{"sets":[],"readFailed":true}']);
  });

  it('takes an ask handed again after the catalogue changed as answered, sending no second reply', async () => {
    names = ['base'];
    await answer();
    names = ['base', 'reviewer'];

    await expect(answer()).resolves.toEqual({ kind: 'answered' });
    expect(replies()).toEqual(['{"sets":["base"],"readFailed":false}']);
  });

  it('leaves a delivery that is no ask to the rest of the ship', async () => {
    await expect(answer({ ...ASK, contentType: 'text/plain' })).resolves.toEqual({ kind: 'notAsk' });
    expect(fleet.state.sent).toEqual([]);
  });

  it('rejects when the database fails, so the ask is not acked', async () => {
    isDatabaseFailing = true;

    await expect(answer()).rejects.toThrow('the database does not answer');
    expect(fleet.state.sent).toEqual([]);
  });

  it('leaves the ask unanswered when the fleet does not answer the reply', async () => {
    fleet.state.isAnswering = false;

    await expect(answer()).resolves.toEqual({ kind: 'refused' });
  });

  it('leaves the ask waiting for a fleet the plugin does not serve', async () => {
    await expect(answer(ASK, false)).resolves.toEqual({ kind: 'left' });
    expect(fleet.state.sent).toEqual([]);
  });
});

describe('a rule sets ask in the inbox round', () => {
  /** An inbox that hands the ask until it is acked; its first acks can be lost. */
  function anInbox(lostAcks = 0) {
    const acked: DeliveryId[] = [];
    const repliesAtAck: number[] = [];
    let remaining = lostAcks;
    const inbox: PluginInbox = {
      receive: () => Promise.resolve(ok(acked.length === 0 ? [ASK] : [])),
      pong: () => Promise.resolve(ok(undefined)),
      ack: (_crewToken, deliveryId) => {
        if (remaining > 0) {
          remaining -= 1;
          return Promise.resolve(err({ code: 'UNAVAILABLE', message: 'The fleet did not answer' }));
        }
        repliesAtAck.push(fleet.state.sent.length);
        acked.push(deliveryId);
        return Promise.resolve(ok(undefined));
      },
    };
    return { inbox, acked, repliesAtAck };
  }

  async function aRound(inbox: PluginInbox) {
    const connections = memoryConnectionStore();
    await connections.save(CREW);
    return createAnswerPings({ connections, inbox, keepUsage: createKeepUsage({ usage: recordingUsageHistory() }), answerAsk: answerAsk() });
  }

  it('acks the ask only after its reply is stored', async () => {
    const { inbox, acked, repliesAtAck } = anInbox();

    await (await aRound(inbox))();

    expect({ acked, repliesAtAck }).toEqual({ acked: [ASK.deliveryId], repliesAtAck: [1] });
  });

  it('leaves the ask unacked while the database fails, and answers it when handed again', async () => {
    const { inbox, acked } = anInbox();
    const round = await aRound(inbox);
    isDatabaseFailing = true;
    await round();
    expect(acked).toEqual([]);
    isDatabaseFailing = false;

    await round();

    expect({ acked, replies: replies() }).toEqual({ acked: [ASK.deliveryId], replies: ['{"sets":[],"readFailed":false}'] });
  });

  it('leaves the ask unacked when the fleet does not take the reply', async () => {
    const { inbox, acked } = anInbox();
    fleet.state.isAnswering = false;

    await (await aRound(inbox))();

    expect(acked).toEqual([]);
  });

  it('answers once when its ack was lost and the catalogue changed before it came again', async () => {
    const { inbox, acked } = anInbox(1);
    const round = await aRound(inbox);
    names = ['base'];
    await round();
    names = ['reviewer'];

    await round();

    expect({ acked, replies: replies() }).toEqual({ acked: [ASK.deliveryId], replies: ['{"sets":["base"],"readFailed":false}'] });
  });
});
