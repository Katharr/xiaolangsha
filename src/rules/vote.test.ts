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
        idempotencyKey: `create-${humanRole}-vote`,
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
        idempotencyKey: `setup-${humanRole}-vote`,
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
        idempotencyKey: `reveal-${humanRole}-vote`,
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

function createVoteState(): EngineState {
  const nightState = createNightState("villager");
  const wolfId = playerIdByRole(nightState.snapshot, "werewolf");
  const seerId = playerIdByRole(nightState.snapshot, "seer");
  const killedVillagerId =
    nightState.snapshot.players.find(
      (player) => player.role === "villager" && !player.isHuman,
    )?.playerId ?? "";
  const wolfSubmitted = expectOk(
    applyToState(nightState, {
      type: "submit_night_action",
      idempotencyKey: "vote-wolf-kills-ai-villager",
      actorId: wolfId,
      actionType: "werewolf_kill",
      targetId: killedVillagerId,
    }),
  );
  const afterWolf = appendResult(nightState, wolfSubmitted);
  const seerSubmitted = expectOk(
    applyToState(afterWolf, {
      type: "submit_night_action",
      idempotencyKey: "vote-seer-checks-wolf",
      actorId: seerId,
      actionType: "seer_check",
      targetId: wolfId,
    }),
  );
  const dayAnnouncement = appendResult(afterWolf, seerSubmitted);
  const announced = expectOk(
    applyToState(dayAnnouncement, {
      type: "confirm_day_announcement",
      idempotencyKey: "vote-confirm-day",
      playerId: humanPlayerId,
    }),
  );
  let currentState = appendResult(dayAnnouncement, announced);

  for (const speakerId of announced.snapshot.speechState?.speakerOrder ?? []) {
    const spoken = expectOk(
      applyToState(currentState, {
        type: "submit_speech",
        idempotencyKey: `vote-speech-${speakerId}`,
        speakerId,
        text: `${speakerId} says something`,
      }),
    );
    currentState = appendResult(currentState, spoken);
  }

  return currentState;
}

function applyToState(state: EngineState, action: GameAction) {
  return applyAction(action, {
    events: state.events,
    snapshot: state.snapshot,
    session: state.session,
    now: "2026-06-18T12:00:05.000Z",
  });
}

function appendResult(state: EngineState, result: RuleEngineSuccess): EngineState {
  return {
    session: result.session,
    snapshot: result.snapshot,
    events: [...state.events, ...result.events],
  };
}

function playerIdByRole(snapshot: GameSnapshot, role: Role): string {
  const player = snapshot.players.find((candidate) => candidate.role === role);

  if (!player) {
    throw new Error(`Missing player with role ${role}.`);
  }

  return player.playerId;
}

function livingAiIds(snapshot: GameSnapshot): string[] {
  return snapshot.players
    .filter((player) => player.alive && !player.isHuman)
    .map((player) => player.playerId);
}

function submitVote(
  state: EngineState,
  voterId: string,
  targetId: string | undefined,
  idempotencyKey: string,
  voteRound: "first" | "tie_break" = "first",
) {
  return applyToState(state, {
    type: "submit_vote",
    idempotencyKey,
    voterId,
    voteRound,
    choiceType: targetId ? "target" : "abstain",
    ...(targetId ? { targetId } : {}),
  });
}

describe("P9-S06 vote, tie, exile, and last words rules", () => {
  it("RULE-003 RULE-005 RULE-006 ISO-004 exiles the unique top target and resolves last words without revealing role", () => {
    let state = createVoteState();
    const wolfId = playerIdByRole(state.snapshot, "werewolf");
    const voters = [humanPlayerId, ...livingAiIds(state.snapshot)];

    for (const voterId of voters) {
      const result = expectOk(
        submitVote(
          state,
          voterId,
          voterId === wolfId ? undefined : wolfId,
          `unique-vote-${voterId}`,
        ),
      );
      state = appendResult(state, result);
    }

    expect(state.snapshot.gamePhase).toBe("exile_last_words");
    expect(state.snapshot.pendingAction).toEqual({
      type: "last_words",
      actorId: wolfId,
      legalTargets: [],
      allowAbstain: false,
    });
    expect(state.snapshot.players.find((player) => player.playerId === wolfId)?.alive).toBe(false);
    expect(state.events.map((event) => event.type)).toEqual(
      expect.arrayContaining(["vote_resolved", "exile_resolved", "player_died"]),
    );

    const humanView = buildVisibleInformation(
      humanPlayerId,
      state.snapshot,
      state.events,
    );
    const exiledDeath = humanView.deadPlayers.find(
      (player) => player.playerId === wolfId,
    );

    expect(exiledDeath?.publicRole).toBeUndefined();
    expect(
      humanView.publicEvents.find(
        (event) =>
          event.type === "player_died" &&
          event.payload.playerId === wolfId,
      )?.payload,
    ).toMatchObject({
      playerId: wolfId,
      deathCause: "exile",
      revealRolePublicly: false,
    });

    const lastWords = expectOk(
      applyToState(state, {
        type: "submit_last_words",
        idempotencyKey: "wolf-last-words",
        speakerId: wolfId,
        text: "Good game.",
      }),
    );

    expect(lastWords.snapshot.gamePhase).toBe("review");
    expect(lastWords.snapshot.winner).toBe("good_team");
    expect(lastWords.snapshot.winReason).toBe("all_werewolves_dead");
    expect(lastWords.session.status).toBe("ended");
    expect(lastWords.events.map((event) => event.type)).toEqual([
      "last_words_submitted",
      "win_checked",
      "phase_changed",
      "game_ended",
    ]);
    expectPayloadsDoNotRevealRoles([
      ...state.events,
      ...lastWords.events,
    ]);
  });

  it("RULE-004 resolves first-round tie through tie speech and second vote, then stops after another tie", () => {
    let state = createVoteState();
    const livingAis = livingAiIds(state.snapshot);
    const firstTarget = livingAis[0] ?? "";
    const secondTarget = livingAis[1] ?? "";

    for (const [voterId, targetId] of [
      [humanPlayerId, firstTarget],
      [livingAis[0], secondTarget],
      [livingAis[1], firstTarget],
      [livingAis[2], secondTarget],
    ] as const) {
      const result = expectOk(
        submitVote(state, voterId, targetId, `tie-first-${voterId}`),
      );
      state = appendResult(state, result);
    }

    expect(state.snapshot.gamePhase).toBe("tie_speech");
    expect(state.snapshot.speechState?.speechKind).toBe("tie_speech");
    expect(state.snapshot.voteState?.resolved).toBe(true);
    const nonTieSpeaker =
      state.snapshot.players.find(
        (player) =>
          player.alive &&
          !state.snapshot.speechState?.speakerOrder.includes(player.playerId),
      )?.playerId ?? "";

    expectErrorCode(
      applyToState(state, {
        type: "submit_tie_speech",
        idempotencyKey: "non-tie-player-speech",
        speakerId: nonTieSpeaker,
        text: "I should not be able to campaign here.",
      }),
      "ACTION_NOT_ALLOWED",
    );

    for (const speakerId of state.snapshot.speechState?.speakerOrder ?? []) {
      const result = expectOk(
        applyToState(state, {
          type: "submit_tie_speech",
          idempotencyKey: `tie-speech-${speakerId}`,
          speakerId,
          text: `${speakerId} tie speech`,
        }),
      );
      state = appendResult(state, result);
    }

    expect(state.snapshot.gamePhase).toBe("tie_vote");
    expect(state.snapshot.voteState?.voteRound).toBe("tie_break");
    const nonTieTarget =
      state.snapshot.players.find(
        (player) =>
          player.alive && !state.snapshot.voteState?.candidateIds.includes(player.playerId),
      )?.playerId ?? "";

    expectErrorCode(
      submitVote(
        state,
        humanPlayerId,
        nonTieTarget,
        "tie-break-non-candidate",
        "tie_break",
      ),
      "ACTION_NOT_ALLOWED",
    );

    for (const [voterId, targetId] of [
      [humanPlayerId, firstTarget],
      [livingAis[0], secondTarget],
      [livingAis[1], firstTarget],
      [livingAis[2], secondTarget],
    ] as const) {
      const result = expectOk(
        submitVote(state, voterId, targetId, `tie-break-${voterId}`, "tie_break"),
      );
      state = appendResult(state, result);
    }

    expect(state.snapshot.gamePhase).toBe("night_action");
    expect(state.snapshot.round).toEqual({ night: 2, day: 1, voteRound: "none" });
    expect(state.snapshot.voteState?.resolved).toBe(true);
    expect(state.snapshot.players.every((player) => player.deathCause !== "exile")).toBe(true);
    expect(state.events.filter((event) => event.type === "vote_resolved")).toHaveLength(2);
  });

  it("RULE-007 RULE-008 rejects self votes, dead targets, wrong rounds, and duplicate submissions without extra facts", () => {
    const state = createVoteState();
    const deadPlayerId =
      state.snapshot.players.find((player) => !player.alive)?.playerId ?? "";
    const targetId = livingAiIds(state.snapshot)[0] ?? "";

    expectErrorCode(
      submitVote(state, humanPlayerId, humanPlayerId, "self-vote"),
      "ACTION_NOT_ALLOWED",
    );
    expectErrorCode(
      submitVote(state, humanPlayerId, deadPlayerId, "dead-target-vote"),
      "ACTION_NOT_ALLOWED",
    );
    expectErrorCode(
      submitVote(state, humanPlayerId, targetId, "wrong-round-vote", "tie_break"),
      "ACTION_NOT_ALLOWED",
    );

    const first = expectOk(
      submitVote(state, humanPlayerId, targetId, "duplicate-vote"),
    );
    const afterFirst = appendResult(state, first);
    const eventCountAfterFirst = afterFirst.events.length;
    const duplicateWithNewKey = submitVote(
      afterFirst,
      humanPlayerId,
      targetId,
      "duplicate-vote-new-key",
    );
    const replayed = expectOk(
      submitVote(afterFirst, humanPlayerId, targetId, "duplicate-vote"),
    );

    expectErrorCode(duplicateWithNewKey, "ACTION_NOT_ALLOWED");
    expect(replayed.events).toEqual([]);
    expect(afterFirst.events.filter((event) => event.type === "vote_submitted")).toHaveLength(1);
    expect(afterFirst.events).toHaveLength(eventCountAfterFirst);
    expectErrorCode(
      applyToState(state, {
        type: "submit_tie_speech",
        idempotencyKey: "tie-speech-before-tie",
        speakerId: targetId,
        text: "This is not tie speech phase.",
      }),
      "ACTION_NOT_ALLOWED",
    );
  });

  it("RULE-007 rejects invalid last words without adding facts", () => {
    let state = createVoteState();
    const wolfId = playerIdByRole(state.snapshot, "werewolf");
    const voters = [humanPlayerId, ...livingAiIds(state.snapshot)];

    for (const voterId of voters) {
      const result = expectOk(
        submitVote(
          state,
          voterId,
          voterId === wolfId ? undefined : wolfId,
          `last-words-setup-${voterId}`,
        ),
      );
      state = appendResult(state, result);
    }

    const livingPlayerId =
      state.snapshot.players.find((player) => player.alive)?.playerId ?? "";
    const eventCount = state.events.length;

    expectErrorCode(
      applyToState(state, {
        type: "submit_last_words",
        idempotencyKey: "living-player-last-words",
        speakerId: livingPlayerId,
        text: "I am not the exiled player.",
      }),
      "ACTION_NOT_ALLOWED",
    );
    expectErrorCode(
      applyToState(createVoteState(), {
        type: "submit_last_words",
        idempotencyKey: "last-words-before-exile",
        speakerId: wolfId,
        text: "This phase is not last words.",
      }),
      "ACTION_NOT_ALLOWED",
    );
    expectErrorCode(
      applyToState(state, {
        type: "submit_last_words",
        idempotencyKey: "empty-last-words",
        speakerId: wolfId,
        text: "   ",
      }),
      "INVALID_ACTION",
    );
    expectErrorCode(
      applyToState(state, {
        type: "submit_last_words",
        idempotencyKey: "overlong-last-words",
        speakerId: wolfId,
        text: "x".repeat(501),
      }),
      "INVALID_ACTION",
    );
    expect(state.events).toHaveLength(eventCount);
  });
});

function expectPayloadsDoNotRevealRoles(events: TruthEvent[]) {
  for (const event of events.filter((candidate) => candidate.visibility.public)) {
    expect(JSON.stringify(event.payload)).not.toMatch(
      /"role"|"faction"|"publicRole"/,
    );
  }
}
