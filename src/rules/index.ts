import type {
  GameAction,
  GamePhase,
  GameMode,
  GameSession,
  GameSnapshot,
  NightActionType,
  PendingAction,
  Player,
  Result,
  RoundRef,
  TruthEvent,
  VisibleInformationSnapshot,
  WinReason,
} from "../shared";
import { err, gameActionSchema, ok } from "../shared";
import { getBoardConfig } from "./boards";
import { assignPlayersWithHumanRole, assignStandardPlayers } from "./identity";
import { buildVisibleInformation } from "./visibility";

export type RuleEngineContext = {
  session?: GameSession;
  snapshot?: GameSnapshot;
  events?: TruthEvent[];
  now: string;
};

export type RuleEngineSuccess = {
  session: GameSession;
  events: TruthEvent[];
  snapshot: GameSnapshot;
  visibleInformation: VisibleInformationSnapshot;
  nextPendingAction?: PendingAction | null;
};

export function applyAction(
  action: unknown,
  context: RuleEngineContext,
): Result<RuleEngineSuccess> {
  const parsed = gameActionSchema.safeParse(action);

  if (!parsed.success) {
    return rulesError("INVALID_ACTION", "Invalid game action.");
  }

  const validAction = parsed.data as GameAction;
  const previousEvents = context.events ?? [];

  if (hasSeenIdempotencyKey(previousEvents, validAction.idempotencyKey)) {
    return buildNoopResult(validAction, context, previousEvents);
  }

  if (
    validAction.type === "create_game" &&
    context.snapshot &&
    context.snapshot.gamePhase !== "mode_select"
  ) {
    return rulesError("ACTION_NOT_ALLOWED", "A game is already in progress.");
  }

  switch (validAction.type) {
    case "create_game":
      return createGame(validAction, context);
    case "confirm_role_setup":
      return confirmRoleSetup(validAction, context, previousEvents);
    case "confirm_role_reveal":
      return confirmRoleReveal(validAction, context, previousEvents);
    case "submit_night_action":
      return submitNightAction(validAction, context, previousEvents);
    case "confirm_day_announcement":
      return confirmDayAnnouncement(validAction, context, previousEvents);
    case "submit_speech":
      return submitSpeech(validAction, context, previousEvents);
    default:
      return rulesError("ACTION_NOT_ALLOWED", "Action is not allowed in this slice.");
  }
}

function createGame(
  action: Extract<GameAction, { type: "create_game" }>,
  context: RuleEngineContext,
): Result<RuleEngineSuccess> {
  const board = getBoardConfig(action.boardId);

  if (!board) {
    return rulesError("INVALID_ACTION", "Unsupported board.");
  }

  const gameId = buildGameId(action.mode, action.idempotencyKey);
  const session = buildSession({
    action,
    gameId,
    currentEventSeq: action.mode === "standard" ? 3 : 1,
    currentSnapshotSeq: action.mode === "standard" ? 3 : 1,
    now: context.now,
  });

  if (action.mode === "free") {
    const snapshot = buildBaseSnapshot(gameId, "role_setup", 1, []);
    const event = buildEvent({
      gameId,
      seq: 1,
      type: "game_created",
      phase: "mode_select",
      source: "human",
      payload: {
        mode: action.mode,
        boardId: action.boardId,
        humanPlayerId: action.humanPlayerId,
      },
      idempotencyKey: action.idempotencyKey,
      now: context.now,
      visibility: { public: false, visibleTo: [], revealInReview: true },
    });

    return ok({
      session,
      events: [event],
      snapshot,
      visibleInformation: buildEmptySetupVisibleInformation(action, snapshot),
      nextPendingAction: snapshot.pendingAction,
    });
  }

  const players = assignStandardPlayers({
    board,
    gameId,
    humanPlayerId: action.humanPlayerId,
    idempotencyKey: action.idempotencyKey,
  });
  const snapshot = buildBaseSnapshot(gameId, "role_reveal", 3, players);
  const events = buildAssignmentEvents({
    action,
    gameId,
    players,
    startingSeq: 1,
    setupPhase: "mode_select",
    now: context.now,
  });
  const visibleInformation = buildVisibleInformation(
    action.humanPlayerId,
    snapshot,
    events,
  );

  return ok({
    session,
    events,
    snapshot,
    visibleInformation,
    nextPendingAction: snapshot.pendingAction,
  });
}

function confirmRoleSetup(
  action: Extract<GameAction, { type: "confirm_role_setup" }>,
  context: RuleEngineContext,
  previousEvents: TruthEvent[],
): Result<RuleEngineSuccess> {
  if (!context.session || !context.snapshot) {
    return rulesError("INVALID_ACTION", "Role setup requires an existing game.");
  }

  if (
    context.session.mode !== "free" ||
    context.snapshot.gamePhase !== "role_setup" ||
    context.session.humanPlayerId !== action.playerId
  ) {
    return rulesError("ACTION_NOT_ALLOWED", "Role setup is not allowed now.");
  }

  const board = getBoardConfig(context.session.boardId);

  if (!board || !board.roles.includes(action.selectedRole)) {
    return rulesError("INVALID_ACTION", "Selected role is not legal.");
  }

  let players;

  try {
    players = assignPlayersWithHumanRole({
      board,
      gameId: context.session.gameId,
      humanPlayerId: action.playerId,
      humanRole: action.selectedRole,
    });
  } catch {
    return rulesError("INVALID_ACTION", "Selected role cannot be assigned.");
  }

  const startingSeq = context.snapshot.lastEventSeq + 1;
  const newEvents = buildRoleAssignmentEvents({
    idempotencyKey: action.idempotencyKey,
    gameId: context.session.gameId,
    players,
    startingSeq,
    setupPhase: "role_setup",
    now: context.now,
  });
  const snapshot = buildBaseSnapshot(
    context.session.gameId,
    "role_reveal",
    startingSeq + newEvents.length - 1,
    players,
  );
  const session = {
    ...context.session,
    currentEventSeq: snapshot.lastEventSeq,
    currentSnapshotSeq: snapshot.lastEventSeq,
  };

  return ok({
    session,
    events: newEvents,
    snapshot,
    visibleInformation: buildVisibleInformation(action.playerId, snapshot, [
      ...previousEvents,
      ...newEvents,
    ]),
    nextPendingAction: snapshot.pendingAction,
  });
}

function confirmRoleReveal(
  action: Extract<GameAction, { type: "confirm_role_reveal" }>,
  context: RuleEngineContext,
  previousEvents: TruthEvent[],
): Result<RuleEngineSuccess> {
  if (!context.session || !context.snapshot) {
    return rulesError("INVALID_ACTION", "Role reveal requires an existing game.");
  }

  if (
    context.snapshot.gamePhase !== "role_reveal" ||
    context.session.humanPlayerId !== action.playerId
  ) {
    return rulesError("ACTION_NOT_ALLOWED", "Role reveal cannot be confirmed now.");
  }

  const nightActors = context.snapshot.players
    .filter((player) => player.role === "werewolf" || player.role === "seer")
    .map((player) => player.playerId);
  const human = context.snapshot.players.find((player) => player.isHuman);
  const pendingAction =
    human && (human.role === "werewolf" || human.role === "seer")
      ? {
          type: "night_action" as const,
          actorId: human.playerId,
          legalTargets: context.snapshot.players
            .filter((player) => player.alive && player.playerId !== human.playerId)
            .map((player) => player.playerId),
          allowAbstain: false,
        }
      : null;
  const startedAt = context.session.startedAt ?? context.now;
  const nextSeq = context.snapshot.lastEventSeq + 1;
  const events = [
    buildEvent({
      gameId: context.session.gameId,
      seq: nextSeq,
      type: "game_started",
      phase: "role_reveal",
      source: "human",
      actorId: action.playerId,
      payload: { firstPhase: "night_action", startedAt },
      idempotencyKey: action.idempotencyKey,
      now: context.now,
      visibility: { public: false, visibleTo: [], revealInReview: true },
    }),
    buildEvent({
      gameId: context.session.gameId,
      seq: nextSeq + 1,
      type: "phase_changed",
      phase: "role_reveal",
      source: "rule_engine",
      payload: {
        fromPhase: "role_reveal",
        toPhase: "night_action",
        reason: "human_confirmed_role_reveal",
      },
      idempotencyKey: action.idempotencyKey,
      now: context.now,
      visibility: { public: true, visibleTo: [], revealInReview: true },
    }),
  ];
  const snapshot: GameSnapshot = {
    ...context.snapshot,
    lastEventSeq: nextSeq + 1,
    gamePhase: "night_action",
    round: { night: 1, day: 0, voteRound: "none" },
    pendingAction,
    nightState: {
      night: 1,
      requiredActorIds: nightActors,
      submittedActorIds: [],
      resolved: false,
      deathPlayerIds: [],
    },
  };
  const session: GameSession = {
    ...context.session,
    status: "active",
    startedAt,
    currentEventSeq: snapshot.lastEventSeq,
    currentSnapshotSeq: snapshot.lastEventSeq,
  };

  return ok({
    session,
    events,
    snapshot,
    visibleInformation: buildVisibleInformation(action.playerId, snapshot, [
      ...previousEvents,
      ...events,
    ]),
    nextPendingAction: snapshot.pendingAction,
  });
}

function submitNightAction(
  action: Extract<GameAction, { type: "submit_night_action" }>,
  context: RuleEngineContext,
  previousEvents: TruthEvent[],
): Result<RuleEngineSuccess> {
  if (!context.session || !context.snapshot || !context.snapshot.nightState) {
    return rulesError("INVALID_ACTION", "Night action requires an existing night.");
  }

  const actor = context.snapshot.players.find(
    (player) => player.playerId === action.actorId,
  );
  const expectedActionType = getNightActionTypeForActor(actor);

  if (
    context.snapshot.gamePhase !== "night_action" ||
    context.snapshot.nightState.resolved ||
    !actor?.alive ||
    !expectedActionType ||
    action.actionType !== expectedActionType ||
    !context.snapshot.nightState.requiredActorIds.includes(action.actorId) ||
    context.snapshot.nightState.submittedActorIds.includes(action.actorId)
  ) {
    return rulesError("ACTION_NOT_ALLOWED", "Night action is not allowed now.");
  }

  if (!action.targetId) {
    return rulesError("INVALID_ACTION", "Night action target is required.");
  }

  const target = context.snapshot.players.find(
    (player) => player.playerId === action.targetId,
  );

  if (!target || !isLegalNightTarget(actor, target, context.snapshot)) {
    return rulesError("ACTION_NOT_ALLOWED", "Night action target is not legal.");
  }

  const nextSeq = context.snapshot.lastEventSeq + 1;
  const submittedEvent = buildEvent({
    gameId: context.session.gameId,
    seq: nextSeq,
    type: "night_action_submitted",
    phase: "night_action",
    source: actor.controller,
    actorId: action.actorId,
    payload: {
      actorId: action.actorId,
      actionType: action.actionType,
      targetId: action.targetId,
    },
    idempotencyKey: action.idempotencyKey,
    now: context.now,
    round: context.snapshot.round,
    visibility: {
      public: false,
      visibleTo: [action.actorId],
      revealInReview: true,
    },
  });
  const submittedActorIds = [
    ...context.snapshot.nightState.submittedActorIds,
    action.actorId,
  ];
  const submittedSnapshot: GameSnapshot = {
    ...context.snapshot,
    lastEventSeq: nextSeq,
    nightState: {
      ...context.snapshot.nightState,
      submittedActorIds,
    },
  };

  if (!hasAllNightActorsSubmitted(submittedSnapshot)) {
    const session = updateSessionSeq(context.session, submittedSnapshot);

    return ok({
      session,
      events: [submittedEvent],
      snapshot: submittedSnapshot,
      visibleInformation: buildVisibleInformation(action.actorId, submittedSnapshot, [
        ...previousEvents,
        submittedEvent,
      ]),
      nextPendingAction: submittedSnapshot.pendingAction,
    });
  }

  return resolveNight({
    action,
    context,
    previousEvents,
    submittedEvent,
    submittedSnapshot,
  });
}

function resolveNight(params: {
  action: Extract<GameAction, { type: "submit_night_action" }>;
  context: RuleEngineContext;
  previousEvents: TruthEvent[];
  submittedEvent: TruthEvent;
  submittedSnapshot: GameSnapshot;
}): Result<RuleEngineSuccess> {
  if (!params.context.session) {
    return rulesError("INVALID_ACTION", "Night resolution requires a session.");
  }

  const allEventsBeforeResolution = [
    ...params.previousEvents,
    params.submittedEvent,
  ];
  const nightSubmissions = getCurrentNightSubmissions(
    allEventsBeforeResolution,
    params.submittedSnapshot,
  );
  let nextSeq = params.submittedSnapshot.lastEventSeq + 1;
  let players = params.submittedSnapshot.players;
  const events: TruthEvent[] = [params.submittedEvent];
  const deathPlayerIds: string[] = [];
  const resolutionEventIdsByActor = new Map<string, string>();

  const wolfSubmission = nightSubmissions.find(
    (event) => event.payload.actionType === "werewolf_kill",
  );
  const seerSubmission = nightSubmissions.find(
    (event) => event.payload.actionType === "seer_check",
  );

  if (wolfSubmission) {
    const targetId = String(wolfSubmission.payload.targetId);
    const resolutionEventId = buildEventId(
      params.context.session.gameId,
      nextSeq,
      "night_action_resolved",
    );
    resolutionEventIdsByActor.set(String(wolfSubmission.actorId), resolutionEventId);
    events.push(
      buildEvent({
        gameId: params.context.session.gameId,
        seq: nextSeq,
        type: "night_action_resolved",
        phase: "night_action",
        source: "rule_engine",
        actorId: wolfSubmission.actorId,
        payload: {
          actorId: wolfSubmission.actorId,
          actionType: "werewolf_kill",
          targetId,
          result: {
            kind: "kill_result",
            targetId,
            killed: true,
            deathEventId: buildEventId(
              params.context.session.gameId,
              nextSeq + (seerSubmission ? 2 : 1),
              "player_died",
            ),
          },
        },
        idempotencyKey: params.action.idempotencyKey,
        now: params.context.now,
        round: params.submittedSnapshot.round,
        visibility: {
          public: false,
          visibleTo: [String(wolfSubmission.actorId)],
          revealInReview: true,
        },
      }),
    );
    nextSeq += 1;
  }

  if (seerSubmission) {
    const targetId = String(seerSubmission.payload.targetId);
    const target = players.find((player) => player.playerId === targetId);
    events.push(
      buildEvent({
        gameId: params.context.session.gameId,
        seq: nextSeq,
        type: "night_action_resolved",
        phase: "night_action",
        source: "rule_engine",
        actorId: seerSubmission.actorId,
        payload: {
          actorId: seerSubmission.actorId,
          actionType: "seer_check",
          targetId,
          result: {
            kind: "seer_check_result",
            targetId,
            factionResult: target?.faction ?? "good_team",
          },
        },
        idempotencyKey: params.action.idempotencyKey,
        now: params.context.now,
        round: params.submittedSnapshot.round,
        visibility: {
          public: false,
          visibleTo: [String(seerSubmission.actorId)],
          revealInReview: true,
        },
      }),
    );
    nextSeq += 1;
  }

  if (wolfSubmission) {
    const targetId = String(wolfSubmission.payload.targetId);
    const deathEvent = buildEvent({
      gameId: params.context.session.gameId,
      seq: nextSeq,
      type: "player_died",
      phase: "night_action",
      source: "rule_engine",
      payload: {
        playerId: targetId,
        deathCause: "night_kill",
        sourceEventId:
          resolutionEventIdsByActor.get(String(wolfSubmission.actorId)) ?? "",
        revealRolePublicly: false,
      },
      idempotencyKey: params.action.idempotencyKey,
      now: params.context.now,
      round: params.submittedSnapshot.round,
      visibility: {
        public: true,
        visibleTo: [],
        revealInReview: true,
      },
    });
    players = players.map((player) =>
      player.playerId === targetId
        ? {
            ...player,
            alive: false,
            deathCause: "night_kill",
            deathEventId: deathEvent.eventId,
            isRoleVisiblePublicly: false,
          }
        : player,
    );
    deathPlayerIds.push(targetId);
    events.push(deathEvent);
    nextSeq += 1;
  }

  const winResult = checkWin(players);
  const checkedAfterEventId = events[events.length - 1]?.eventId ?? params.submittedEvent.eventId;
  events.push(
    buildEvent({
      gameId: params.context.session.gameId,
      seq: nextSeq,
      type: "win_checked",
      phase: "night_action",
      source: "rule_engine",
      payload: {
        ...(winResult
          ? {
              winner: winResult.winner,
              winReason: winResult.winReason,
            }
          : {}),
        checkedAfterEventId,
      },
      idempotencyKey: params.action.idempotencyKey,
      now: params.context.now,
      round: params.submittedSnapshot.round,
      visibility: {
        public: Boolean(winResult),
        visibleTo: [],
        revealInReview: true,
      },
    }),
  );
  nextSeq += 1;

  const toPhase: GamePhase = winResult ? "review" : "day_announcement";
  const nextRound = winResult
    ? params.submittedSnapshot.round
    : {
        ...params.submittedSnapshot.round,
        day: Math.max(
          params.submittedSnapshot.round.day,
          params.submittedSnapshot.round.night,
        ),
        voteRound: "none" as const,
      };
  events.push(
    buildEvent({
      gameId: params.context.session.gameId,
      seq: nextSeq,
      type: "phase_changed",
      phase: "night_action",
      source: "rule_engine",
      payload: {
        fromPhase: "night_action",
        toPhase,
        reason: winResult ? "win_condition_met" : "night_resolved",
      },
      idempotencyKey: params.action.idempotencyKey,
      now: params.context.now,
      round: params.submittedSnapshot.round,
      visibility: {
        public: true,
        visibleTo: [],
        revealInReview: true,
      },
    }),
  );
  nextSeq += 1;

  if (winResult) {
    events.push(
      buildEvent({
        gameId: params.context.session.gameId,
        seq: nextSeq,
        type: "game_ended",
        phase: "review",
        source: "rule_engine",
        payload: {
          winner: winResult.winner,
          winReason: winResult.winReason,
          endedAt: params.context.now,
        },
        idempotencyKey: params.action.idempotencyKey,
        now: params.context.now,
        round: params.submittedSnapshot.round,
        visibility: {
          public: true,
          visibleTo: [],
          revealInReview: true,
        },
      }),
    );
    nextSeq += 1;
  }

  const snapshot: GameSnapshot = {
    ...params.submittedSnapshot,
    lastEventSeq: nextSeq - 1,
    gamePhase: toPhase,
    round: nextRound,
    players,
    pendingAction: null,
    nightState: {
      ...params.submittedSnapshot.nightState!,
      resolved: true,
      deathPlayerIds,
    },
    humanParticipationState:
      players.find((player) => player.isHuman)?.alive === false
        ? "dead_spectating"
        : params.submittedSnapshot.humanParticipationState,
    ...(winResult
      ? {
          winner: winResult.winner,
          winReason: winResult.winReason,
          lastResolvedEventId: events[events.length - 1]?.eventId,
        }
      : {
          lastResolvedEventId: events[events.length - 1]?.eventId,
        }),
  };
  const session: GameSession = {
    ...params.context.session,
    status: winResult ? "ended" : params.context.session.status,
    endedAt: winResult ? params.context.now : params.context.session.endedAt,
    currentEventSeq: snapshot.lastEventSeq,
    currentSnapshotSeq: snapshot.lastEventSeq,
  };

  return ok({
    session,
    events,
    snapshot,
    visibleInformation: buildVisibleInformation(params.action.actorId, snapshot, [
      ...params.previousEvents,
      ...events,
    ]),
    nextPendingAction: snapshot.pendingAction,
  });
}

function confirmDayAnnouncement(
  action: Extract<GameAction, { type: "confirm_day_announcement" }>,
  context: RuleEngineContext,
  previousEvents: TruthEvent[],
): Result<RuleEngineSuccess> {
  if (!context.session || !context.snapshot) {
    return rulesError("INVALID_ACTION", "Day announcement requires an existing game.");
  }

  if (
    context.snapshot.gamePhase !== "day_announcement" ||
    context.session.humanPlayerId !== action.playerId
  ) {
    return rulesError("ACTION_NOT_ALLOWED", "Day announcement cannot be confirmed now.");
  }

  const human = context.snapshot.players.find((player) => player.isHuman);

  if (!human?.alive) {
    return rulesError("ACTION_NOT_ALLOWED", "Dead human player cannot confirm day announcement.");
  }

  const speakerOrder = context.snapshot.players
    .filter((player) => player.alive)
    .sort((left, right) => left.seat - right.seat)
    .map((player) => player.playerId);
  const currentSpeakerId = speakerOrder[0];
  const nextSeq = context.snapshot.lastEventSeq + 1;
  const events = [
    buildEvent({
      gameId: context.session.gameId,
      seq: nextSeq,
      type: "day_announced",
      phase: "day_announcement",
      source: "rule_engine",
      payload: {
        day: context.snapshot.round.day,
        deathPlayerIds: context.snapshot.nightState?.deathPlayerIds ?? [],
      },
      idempotencyKey: action.idempotencyKey,
      now: context.now,
      round: context.snapshot.round,
      visibility: { public: true, visibleTo: [], revealInReview: true },
    }),
    buildEvent({
      gameId: context.session.gameId,
      seq: nextSeq + 1,
      type: "phase_changed",
      phase: "day_announcement",
      source: "rule_engine",
      payload: {
        fromPhase: "day_announcement",
        toPhase: "day_speech",
        reason: "day_announcement_confirmed",
      },
      idempotencyKey: action.idempotencyKey,
      now: context.now,
      round: context.snapshot.round,
      visibility: { public: true, visibleTo: [], revealInReview: true },
    }),
  ];
  const snapshot: GameSnapshot = {
    ...context.snapshot,
    lastEventSeq: nextSeq + 1,
    gamePhase: "day_speech",
    speechState: {
      day: context.snapshot.round.day,
      speechKind: "day_speech",
      speakerOrder,
      currentSpeakerId,
      completedSpeakerIds: [],
    },
    pendingAction: currentSpeakerId
      ? {
          type: "speech",
          actorId: currentSpeakerId,
          legalTargets: [],
          allowAbstain: false,
        }
      : null,
  };
  const session = updateSessionSeq(context.session, snapshot);

  return ok({
    session,
    events,
    snapshot,
    visibleInformation: buildVisibleInformation(action.playerId, snapshot, [
      ...previousEvents,
      ...events,
    ]),
    nextPendingAction: snapshot.pendingAction,
  });
}

function submitSpeech(
  action: Extract<GameAction, { type: "submit_speech" }>,
  context: RuleEngineContext,
  previousEvents: TruthEvent[],
): Result<RuleEngineSuccess> {
  if (!context.session || !context.snapshot || !context.snapshot.speechState) {
    return rulesError("INVALID_ACTION", "Speech requires an active speech state.");
  }

  if (context.snapshot.gamePhase !== "day_speech") {
    return rulesError("ACTION_NOT_ALLOWED", "Speech is not allowed now.");
  }

  const speaker = context.snapshot.players.find(
    (player) => player.playerId === action.speakerId,
  );

  if (
    !speaker?.alive ||
    context.snapshot.speechState.currentSpeakerId !== action.speakerId
  ) {
    return rulesError("ACTION_NOT_ALLOWED", "It is not this speaker's turn.");
  }

  if (!isValidSpeechText(action.text)) {
    return rulesError("INVALID_ACTION", "Speech text must be 1 to 500 characters.");
  }

  const nextSeq = context.snapshot.lastEventSeq + 1;
  const speechEvent = buildEvent({
    gameId: context.session.gameId,
    seq: nextSeq,
    type: "speech_submitted",
    phase: "day_speech",
    source: speaker.controller,
    actorId: action.speakerId,
    payload: {
      speakerId: action.speakerId,
      day: context.snapshot.speechState.day,
      text: action.text,
    },
    idempotencyKey: action.idempotencyKey,
    now: context.now,
    round: context.snapshot.round,
    visibility: { public: true, visibleTo: [], revealInReview: true },
  });
  const completedSpeakerIds = [
    ...context.snapshot.speechState.completedSpeakerIds,
    action.speakerId,
  ];
  const nextSpeakerId = context.snapshot.speechState.speakerOrder.find(
    (speakerId) => !completedSpeakerIds.includes(speakerId),
  );
  const events: TruthEvent[] = [speechEvent];
  let snapshot: GameSnapshot;

  if (nextSpeakerId) {
    snapshot = {
      ...context.snapshot,
      lastEventSeq: nextSeq,
      speechState: {
        ...context.snapshot.speechState,
        currentSpeakerId: nextSpeakerId,
        completedSpeakerIds,
      },
      pendingAction: {
        type: "speech",
        actorId: nextSpeakerId,
        legalTargets: [],
        allowAbstain: false,
      },
    };
  } else {
    const phaseChanged = buildEvent({
      gameId: context.session.gameId,
      seq: nextSeq + 1,
      type: "phase_changed",
      phase: "day_speech",
      source: "rule_engine",
      payload: {
        fromPhase: "day_speech",
        toPhase: "vote",
        reason: "all_speeches_completed",
      },
      idempotencyKey: action.idempotencyKey,
      now: context.now,
      round: context.snapshot.round,
      visibility: { public: true, visibleTo: [], revealInReview: true },
    });
    const alivePlayerIds = context.snapshot.players
      .filter((player) => player.alive)
      .map((player) => player.playerId);
    const legalVoteTargets = alivePlayerIds.filter(
      (playerId) => playerId !== context.session?.humanPlayerId,
    );

    events.push(phaseChanged);
    snapshot = {
      ...context.snapshot,
      lastEventSeq: nextSeq + 1,
      gamePhase: "vote",
      pendingAction: {
        type: "vote",
        actorId: context.session.humanPlayerId,
        legalTargets: legalVoteTargets,
        allowAbstain: true,
      },
      speechState: {
        ...context.snapshot.speechState,
        currentSpeakerId: undefined,
        completedSpeakerIds,
      },
      voteState: {
        day: context.snapshot.round.day,
        voteRound: "first",
        eligibleVoterIds: alivePlayerIds,
        submittedVoterIds: [],
        candidateIds: alivePlayerIds,
        allowAbstain: true,
        resolved: false,
      },
    };
  }

  const session = updateSessionSeq(context.session, snapshot);

  return ok({
    session,
    events,
    snapshot,
    visibleInformation: buildVisibleInformation(action.speakerId, snapshot, [
      ...previousEvents,
      ...events,
    ]),
    nextPendingAction: snapshot.pendingAction,
  });
}

function buildNoopResult(
  action: GameAction,
  context: RuleEngineContext,
  previousEvents: TruthEvent[],
): Result<RuleEngineSuccess> {
  if (!context.session || !context.snapshot) {
    return rulesError("DUPLICATE_SUBMIT", "Duplicate action ignored.");
  }

  const viewerId = getViewerId(action, context.session);

  if (
    !canBuildVisibleInformationForViewer(viewerId, {
      session: context.session,
      snapshot: context.snapshot,
    })
  ) {
    return rulesError("ACTION_NOT_ALLOWED", "Action actor is not part of this game.");
  }

  return ok({
    session: context.session,
    events: [],
    snapshot: context.snapshot,
    visibleInformation: buildVisibleInformation(
      viewerId,
      context.snapshot,
      previousEvents,
    ),
    nextPendingAction: context.snapshot.pendingAction,
  });
}

function canBuildVisibleInformationForViewer(
  viewerId: string,
  context: Required<Pick<RuleEngineContext, "session" | "snapshot">>,
): boolean {
  if (context.snapshot.players.length === 0) {
    return (
      context.snapshot.gamePhase === "role_setup" &&
      viewerId === context.session.humanPlayerId
    );
  }

  return context.snapshot.players.some((player) => player.playerId === viewerId);
}

function buildSession(params: {
  action: Extract<GameAction, { type: "create_game" }>;
  gameId: string;
  currentEventSeq: number;
  currentSnapshotSeq: number;
  now: string;
}): GameSession {
  return {
    gameId: params.gameId,
    schemaVersion: "phase3-mvp-v1",
    mode: params.action.mode,
    boardId: params.action.boardId,
    status: "created",
    createdAt: params.now,
    currentEventSeq: params.currentEventSeq,
    currentSnapshotSeq: params.currentSnapshotSeq,
    humanPlayerId: params.action.humanPlayerId,
    randomSeed: params.action.idempotencyKey,
  };
}

function buildBaseSnapshot(
  gameId: string,
  gamePhase: "role_setup" | "role_reveal",
  lastEventSeq: number,
  players: GameSnapshot["players"],
): GameSnapshot {
  const pendingAction =
    gamePhase === "role_reveal"
      ? {
          type: "confirm" as const,
          actorId: players.find((player) => player.isHuman)?.playerId,
          legalTargets: [],
          allowAbstain: false,
        }
      : null;

  return {
    gameId,
    lastEventSeq,
    gamePhase,
    humanParticipationState: "alive",
    round: { night: 0, day: 0, voteRound: "none" },
    players,
    pendingAction,
  };
}

function buildAssignmentEvents(params: {
  action: {
    idempotencyKey: string;
    mode: GameMode;
    boardId: string;
    humanPlayerId: string;
  };
  gameId: string;
  players: GameSnapshot["players"];
  startingSeq: number;
  setupPhase: "mode_select" | "role_setup";
  now: string;
}): TruthEvent[] {
  return [
    buildEvent({
      gameId: params.gameId,
      seq: params.startingSeq,
      type: "game_created",
      phase: params.setupPhase,
      source: "human",
      payload: {
        mode: params.action.mode,
        boardId: params.action.boardId,
        humanPlayerId: params.action.humanPlayerId,
      },
      idempotencyKey: params.action.idempotencyKey,
      now: params.now,
      visibility: { public: false, visibleTo: [], revealInReview: true },
    }),
    ...buildRoleAssignmentEvents({
      idempotencyKey: params.action.idempotencyKey,
      gameId: params.gameId,
      players: params.players,
      startingSeq: params.startingSeq + 1,
      setupPhase: params.setupPhase,
      now: params.now,
    }),
  ];
}

function buildRoleAssignmentEvents(params: {
  idempotencyKey: string;
  gameId: string;
  players: GameSnapshot["players"];
  startingSeq: number;
  setupPhase: "mode_select" | "role_setup";
  now: string;
}): TruthEvent[] {
  const human = params.players.find((player) => player.isHuman);

  if (!human) {
    throw new Error("Assigned players must include a human.");
  }

  return [
    buildEvent({
      gameId: params.gameId,
      seq: params.startingSeq,
      type: "players_assigned",
      phase: params.setupPhase,
      source: "rule_engine",
      payload: {
        players: params.players.map((player) => ({
          playerId: player.playerId,
          seat: player.seat,
          controller: player.controller,
          role: player.role,
          faction: player.faction,
        })),
      },
      idempotencyKey: params.idempotencyKey,
      now: params.now,
      visibility: { public: false, visibleTo: [], revealInReview: true },
    }),
    buildEvent({
      gameId: params.gameId,
      seq: params.startingSeq + 1,
      type: "human_role_revealed",
      phase: "role_reveal",
      source: "rule_engine",
      actorId: human.playerId,
      payload: {
        playerId: human.playerId,
        seat: human.seat,
        role: human.role,
      },
      idempotencyKey: params.idempotencyKey,
      now: params.now,
      visibility: {
        public: false,
        visibleTo: [human.playerId],
        revealInReview: true,
      },
    }),
  ];
}

function buildEmptySetupVisibleInformation(
  action: Extract<GameAction, { type: "create_game" }>,
  snapshot: GameSnapshot,
): VisibleInformationSnapshot {
  return {
    gameId: snapshot.gameId,
    viewerId: action.humanPlayerId,
    generatedAtSeq: snapshot.lastEventSeq,
    gamePhase: snapshot.gamePhase,
    humanParticipationState: snapshot.humanParticipationState,
    round: snapshot.round,
    ownSeat: 1,
    ownRole: "villager",
    ownFaction: "good_team",
    alivePlayers: [],
    deadPlayers: [],
    publicEvents: [],
    privateEvents: [],
    speeches: [],
    votes: [],
    legalActions: [
      {
        actionType: "confirm",
        actorId: action.humanPlayerId,
        legalTargets: [],
        allowAbstain: false,
        required: true,
      },
    ],
    canAct: true,
  };
}

function buildEvent(params: {
  gameId: string;
  seq: number;
  type: TruthEvent["type"];
  phase: TruthEvent["phase"];
  source: TruthEvent["source"];
  payload: Record<string, unknown>;
  idempotencyKey: string;
  now: string;
  visibility: TruthEvent["visibility"];
  actorId?: string;
  round?: RoundRef;
}): TruthEvent {
  return {
    eventId: buildEventId(params.gameId, params.seq, params.type),
    gameId: params.gameId,
    seq: params.seq,
    type: params.type,
    phase: params.phase,
    round: params.round ?? roundForPhase(params.phase),
    actorId: params.actorId,
    source: params.source,
    payload: params.payload,
    visibility: params.visibility,
    metadata: {
      idempotencyKey: params.idempotencyKey,
      generatedBy:
        params.source === "human" || params.source === "ai"
          ? params.source
          : "rule_engine",
    },
    createdAt: params.now,
  };
}

function buildEventId(
  gameId: string,
  seq: number,
  type: TruthEvent["type"],
): string {
  return `${gameId}-${seq}-${type}`;
}

function roundForPhase(phase: TruthEvent["phase"]): RoundRef {
  if (phase === "night_action") {
    return { night: 1, day: 0, voteRound: "none" };
  }

  return { night: 0, day: 0, voteRound: "none" };
}

function hasSeenIdempotencyKey(
  events: TruthEvent[],
  idempotencyKey: string,
): boolean {
  return events.some((event) => event.metadata.idempotencyKey === idempotencyKey);
}

function updateSessionSeq(
  session: GameSession,
  snapshot: GameSnapshot,
): GameSession {
  return {
    ...session,
    currentEventSeq: snapshot.lastEventSeq,
    currentSnapshotSeq: snapshot.lastEventSeq,
  };
}

function getNightActionTypeForActor(
  actor: Player | undefined,
): Exclude<NightActionType, "none"> | null {
  if (actor?.role === "werewolf") {
    return "werewolf_kill";
  }

  if (actor?.role === "seer") {
    return "seer_check";
  }

  return null;
}

function isLegalNightTarget(
  actor: Player,
  target: Player,
  snapshot: GameSnapshot,
): boolean {
  if (!target.alive || target.playerId === actor.playerId) {
    return false;
  }

  if (
    actor.role === "werewolf" &&
    snapshot.round.night === 1 &&
    target.isHuman
  ) {
    return false;
  }

  return true;
}

function hasAllNightActorsSubmitted(snapshot: GameSnapshot): boolean {
  const nightState = snapshot.nightState;

  if (!nightState) {
    return false;
  }

  return nightState.requiredActorIds.every((actorId) =>
    nightState.submittedActorIds.includes(actorId),
  );
}

function getCurrentNightSubmissions(
  events: TruthEvent[],
  snapshot: GameSnapshot,
): TruthEvent[] {
  const submittedActorIds = snapshot.nightState?.submittedActorIds ?? [];

  return submittedActorIds.flatMap((actorId) => {
    const event = [...events]
      .reverse()
      .find(
        (candidate) =>
          candidate.type === "night_action_submitted" &&
          candidate.phase === "night_action" &&
          candidate.actorId === actorId,
      );

    return event ? [event] : [];
  });
}

function checkWin(
  players: Player[],
): { winner: Player["faction"]; winReason: WinReason } | null {
  const aliveWerewolves = players.filter(
    (player) => player.alive && player.role === "werewolf",
  );
  const aliveGoodPlayers = players.filter(
    (player) => player.alive && player.faction === "good_team",
  );

  if (aliveWerewolves.length === 0) {
    return {
      winner: "good_team",
      winReason: "all_werewolves_dead",
    };
  }

  if (aliveWerewolves.length >= aliveGoodPlayers.length) {
    return {
      winner: "werewolf_team",
      winReason: "werewolves_reach_parity",
    };
  }

  return null;
}

function isValidSpeechText(text: string): boolean {
  return text.trim().length >= 1 && text.length <= 500;
}

function getViewerId(action: GameAction, session: GameSession): string {
  if ("playerId" in action) {
    return action.playerId;
  }

  if ("actorId" in action) {
    return action.actorId;
  }

  if ("voterId" in action) {
    return action.voterId;
  }

  if ("speakerId" in action) {
    return action.speakerId;
  }

  return session.humanPlayerId;
}

function buildGameId(mode: GameMode, idempotencyKey: string): string {
  return `game-${mode}-${idempotencyKey}`;
}

function rulesError(
  code: "INVALID_ACTION" | "ACTION_NOT_ALLOWED" | "DUPLICATE_SUBMIT",
  message: string,
): Result<never> {
  return err({
    code,
    message,
    retryable: false,
    source: "rules",
  });
}
