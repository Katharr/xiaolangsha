import { describe, expect, it } from "vitest";

import type {
  GameAction,
  GameSession,
  GameSnapshot,
  Role,
  TruthEvent,
} from "../shared";
import { applyAction, type RuleEngineSuccess } from "./index";
import { buildVisibleInformation } from "./visibility";

const boardId = "mvp_5p_wolf_seer_3villagers";
const humanPlayerId = "human-1";

type EngineState = {
  session: GameSession;
  snapshot: GameSnapshot;
  events: TruthEvent[];
};

function expectOk(result: ReturnType<typeof applyAction>): RuleEngineSuccess {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(result.error.message);
  }

  return result.data;
}

function expectErrorCode(
  result: ReturnType<typeof applyAction>,
  code: "INVALID_ACTION" | "ACTION_NOT_ALLOWED" | "DUPLICATE_SUBMIT",
) {
  expect(result.ok).toBe(false);
  if (result.ok) {
    throw new Error("Expected action to be rejected.");
  }

  expect(result.error.code).toBe(code);
}

function createNightState(humanRole: Role = "villager"): EngineState {
  const created = expectOk(
    applyAction(
      {
        type: "create_game",
        idempotencyKey: `create-${humanRole}-day`,
        mode: "free",
        boardId,
        humanPlayerId,
      },
      { now: "2026-06-18T12:00:00.000Z" },
    ),
  );
  const assigned = expectOk(
    applyAction(
      {
        type: "confirm_role_setup",
        idempotencyKey: `setup-${humanRole}-day`,
        playerId: humanPlayerId,
        selectedRole: humanRole,
      },
      {
        events: created.events,
        snapshot: created.snapshot,
        session: created.session,
        now: "2026-06-18T12:00:01.000Z",
      },
    ),
  );
  const assignedEvents = [...created.events, ...assigned.events];
  const started = expectOk(
    applyAction(
      {
        type: "confirm_role_reveal",
        idempotencyKey: `reveal-${humanRole}-day`,
        playerId: humanPlayerId,
      },
      {
        events: assignedEvents,
        snapshot: assigned.snapshot,
        session: assigned.session,
        now: "2026-06-18T12:00:02.000Z",
      },
    ),
  );

  return {
    session: started.session,
    snapshot: started.snapshot,
    events: [...assignedEvents, ...started.events],
  };
}

function createDayAnnouncementState(): EngineState {
  const nightState = createNightState("villager");
  const wolfId = playerIdByRole(nightState.snapshot, "werewolf");
  const seerId = playerIdByRole(nightState.snapshot, "seer");
  const killedVillagerId =
    nightState.snapshot.players.find(
      (player) => player.role === "villager" && !player.isHuman,
    )?.playerId ?? "";
  const wolfSubmitted = expectOk(
    applyAction(
      {
        type: "submit_night_action",
        idempotencyKey: "day-wolf-kills-ai-villager",
        actorId: wolfId,
        actionType: "werewolf_kill",
        targetId: killedVillagerId,
      },
      {
        events: nightState.events,
        snapshot: nightState.snapshot,
        session: nightState.session,
        now: "2026-06-18T12:00:03.000Z",
      },
    ),
  );
  const afterWolf = {
    session: wolfSubmitted.session,
    snapshot: wolfSubmitted.snapshot,
    events: [...nightState.events, ...wolfSubmitted.events],
  };
  const seerSubmitted = expectOk(
    applyAction(
      {
        type: "submit_night_action",
        idempotencyKey: "day-seer-checks-wolf",
        actorId: seerId,
        actionType: "seer_check",
        targetId: wolfId,
      },
      {
        events: afterWolf.events,
        snapshot: afterWolf.snapshot,
        session: afterWolf.session,
        now: "2026-06-18T12:00:04.000Z",
      },
    ),
  );

  return {
    session: seerSubmitted.session,
    snapshot: seerSubmitted.snapshot,
    events: [...afterWolf.events, ...seerSubmitted.events],
  };
}

function applyToState(state: EngineState, action: GameAction) {
  return applyAction(action, {
    events: state.events,
    snapshot: state.snapshot,
    session: state.session,
    now: "2026-06-18T12:00:05.000Z",
  });
}

function playerIdByRole(snapshot: GameSnapshot, role: Role): string {
  const player = snapshot.players.find((candidate) => candidate.role === role);

  if (!player) {
    throw new Error(`Missing player with role ${role}.`);
  }

  return player.playerId;
}

describe("P9-S05 day announcement and ordered speech rules", () => {
  it("STATE-001 ISO-004 confirms day announcement into ordered speeches without revealing dead identity", () => {
    const state = createDayAnnouncementState();
    const result = expectOk(
      applyToState(state, {
        type: "confirm_day_announcement",
        idempotencyKey: "confirm-day-announcement",
        playerId: humanPlayerId,
      }),
    );
    const allEvents = [...state.events, ...result.events];
    const humanView = buildVisibleInformation(
      humanPlayerId,
      result.snapshot,
      allEvents,
    );

    expect(result.snapshot.gamePhase).toBe("day_speech");
    const expectedSpeakerOrder = result.snapshot.players
      .filter((player) => player.alive)
      .sort((left, right) => left.seat - right.seat)
      .map((player) => player.playerId);

    expect(result.snapshot.speechState).toEqual({
      day: 1,
      speechKind: "day_speech",
      speakerOrder: expectedSpeakerOrder,
      currentSpeakerId: "human-1",
      completedSpeakerIds: [],
    });
    expect(result.snapshot.pendingAction).toEqual({
      type: "speech",
      actorId: humanPlayerId,
      legalTargets: [],
      allowAbstain: false,
    });
    expect(result.events.map((event) => event.type)).toEqual([
      "day_announced",
      "phase_changed",
    ]);
    expect(humanView.deadPlayers).toHaveLength(1);
    expect(humanView.deadPlayers[0]?.publicRole).toBeUndefined();
  });

  it("RULE-007 RULE-008 records current speaker text and advances to the next living seat", () => {
    const state = createDayAnnouncementState();
    const announced = expectOk(
      applyToState(state, {
        type: "confirm_day_announcement",
        idempotencyKey: "confirm-day-for-human-speech",
        playerId: humanPlayerId,
      }),
    );
    const afterAnnouncement = {
      session: announced.session,
      snapshot: announced.snapshot,
      events: [...state.events, ...announced.events],
    };
    const spoken = expectOk(
      applyToState(afterAnnouncement, {
        type: "submit_speech",
        idempotencyKey: "human-day-speech",
        speakerId: humanPlayerId,
        text: "我先报一下，我这里没有额外信息。",
      }),
    );
    const allEvents = [...afterAnnouncement.events, ...spoken.events];
    const humanView = buildVisibleInformation(
      humanPlayerId,
      spoken.snapshot,
      allEvents,
    );

    expect(spoken.events).toHaveLength(1);
    expect(spoken.events[0]?.type).toBe("speech_submitted");
    expect(spoken.events[0]?.payload).toEqual({
      speakerId: humanPlayerId,
      day: 1,
      text: "我先报一下，我这里没有额外信息。",
    });
    expect(spoken.snapshot.gamePhase).toBe("day_speech");
    expect(spoken.snapshot.speechState?.currentSpeakerId).toBe("ai-1");
    expect(spoken.snapshot.speechState?.completedSpeakerIds).toEqual([
      humanPlayerId,
    ]);
    expect(spoken.snapshot.pendingAction).toEqual({
      type: "speech",
      actorId: "ai-1",
      legalTargets: [],
      allowAbstain: false,
    });
    expect(humanView.speeches[0]).toMatchObject({
      speakerId: humanPlayerId,
      day: 1,
      speechKind: "day_speech",
      text: "我先报一下，我这里没有额外信息。",
    });
  });

  it("STATE-001 advances to vote after all living players speak without creating vote facts", () => {
    const state = createDayAnnouncementState();
    const announced = expectOk(
      applyToState(state, {
        type: "confirm_day_announcement",
        idempotencyKey: "confirm-day-for-all-speeches",
        playerId: humanPlayerId,
      }),
    );
    let currentState = {
      session: announced.session,
      snapshot: announced.snapshot,
      events: [...state.events, ...announced.events],
    };

    const speakerOrder = announced.snapshot.speechState?.speakerOrder ?? [];

    for (const speakerId of speakerOrder) {
      const spoken = expectOk(
        applyToState(currentState, {
          type: "submit_speech",
          idempotencyKey: `speech-${speakerId}`,
          speakerId,
          text: `${speakerId} 发言`,
        }),
      );
      currentState = {
        session: spoken.session,
        snapshot: spoken.snapshot,
        events: [...currentState.events, ...spoken.events],
      };
    }

    expect(currentState.snapshot.gamePhase).toBe("vote");
    const expectedVoteTargets = currentState.snapshot.players
      .filter((player) => player.alive && !player.isHuman)
      .map((player) => player.playerId);

    expect(currentState.snapshot.pendingAction).toEqual({
      type: "vote",
      actorId: humanPlayerId,
      legalTargets: expectedVoteTargets,
      allowAbstain: true,
    });
    expect(currentState.events.filter((event) => event.type === "speech_submitted")).toHaveLength(speakerOrder.length);
    expect(currentState.events.some((event) => event.type === "vote_submitted")).toBe(false);
    expect(currentState.events.some((event) => event.type === "vote_resolved")).toBe(false);
  });

  it("RULE-007 rejects empty, overlong, dead, and out-of-turn speeches without facts", () => {
    const state = createDayAnnouncementState();
    const announced = expectOk(
      applyToState(state, {
        type: "confirm_day_announcement",
        idempotencyKey: "confirm-day-for-rejections",
        playerId: humanPlayerId,
      }),
    );
    const afterAnnouncement = {
      session: announced.session,
      snapshot: announced.snapshot,
      events: [...state.events, ...announced.events],
    };
    const deadPlayerId =
      afterAnnouncement.snapshot.players.find((player) => !player.alive)
        ?.playerId ?? "";
    const beforeEvents = [...afterAnnouncement.events];

    expectErrorCode(
      applyToState(afterAnnouncement, {
        type: "submit_speech",
        idempotencyKey: "empty-speech",
        speakerId: humanPlayerId,
        text: "   ",
      }),
      "INVALID_ACTION",
    );
    expectErrorCode(
      applyToState(afterAnnouncement, {
        type: "submit_speech",
        idempotencyKey: "overlong-speech",
        speakerId: humanPlayerId,
        text: "太".repeat(501),
      }),
      "INVALID_ACTION",
    );
    expectErrorCode(
      applyToState(afterAnnouncement, {
        type: "submit_speech",
        idempotencyKey: "out-of-turn-speech",
        speakerId: "ai-1",
        text: "抢发言",
      }),
      "ACTION_NOT_ALLOWED",
    );
    expectErrorCode(
      applyToState(afterAnnouncement, {
        type: "submit_speech",
        idempotencyKey: "dead-speech",
        speakerId: deadPlayerId,
        text: "我已经死了但还想说话",
      }),
      "ACTION_NOT_ALLOWED",
    );
    expect(afterAnnouncement.events).toEqual(beforeEvents);
  });

  it("RULE-008 replays duplicate speech without duplicate events or state changes", () => {
    const state = createDayAnnouncementState();
    const announced = expectOk(
      applyToState(state, {
        type: "confirm_day_announcement",
        idempotencyKey: "confirm-day-for-replay",
        playerId: humanPlayerId,
      }),
    );
    const afterAnnouncement = {
      session: announced.session,
      snapshot: announced.snapshot,
      events: [...state.events, ...announced.events],
    };
    const action: GameAction = {
      type: "submit_speech",
      idempotencyKey: "same-human-speech",
      speakerId: humanPlayerId,
      text: "第一次发言。",
    };
    const spoken = expectOk(applyToState(afterAnnouncement, action));
    const afterSpeech = {
      session: spoken.session,
      snapshot: spoken.snapshot,
      events: [...afterAnnouncement.events, ...spoken.events],
    };
    const replayed = expectOk(applyToState(afterSpeech, action));

    expect(replayed.events).toEqual([]);
    expect(replayed.snapshot).toEqual(spoken.snapshot);
    expect(replayed.session).toEqual(spoken.session);
  });
});
