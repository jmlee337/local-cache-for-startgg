import EventEmitter from 'events';
import { BrowserWindow } from 'electron';
import AsyncLock from 'async-lock';
import Bottleneck from 'bottleneck';
import {
  AdminedTournament,
  ApiError,
  ApiGameData,
  TransactionType,
  DbEntrant,
  DbEvent,
  DbPhase,
  DbPool,
  DbSet,
  DbTournament,
  SyncResult,
  DbStation,
  DbStream,
  SyncState,
  ConflictReason,
  DbSeed,
  DbSetGame,
  DbParticipant,
} from '../common/types';
import {
  upsertTournament,
  updateEvent,
  getLoadedEventIds,
  getNextTransaction,
  finalizeTransaction,
  deleteTransaction,
  markTransactionConflict,
  updateSetIds,
  replaceParticipants,
} from './db';

function toStreamSource(streamSource: number) {
  switch (streamSource) {
    case 1:
      return 'TWITCH';
    case 2:
      return 'HITBOX';
    case 3:
      return 'STREAMME';
    case 4:
      return 'MIXER';
    case 5:
      return 'YOUTUBE';
    default:
      return 'UNKNOWN';
  }
}

const lock = new AsyncLock();
const KEY = 'key';

const limiter = new Bottleneck({
  minTime: 1000,
});

let apiKey = '';
export function setApiKey(newApiKey: string) {
  apiKey = newApiKey;
}

async function wrappedFetch(
  input: URL | RequestInfo,
  init?: RequestInit | undefined,
) {
  let response: Response | undefined;
  let json: any;
  try {
    response = await fetch(input, init);
    json = await response.json();
  } catch (e: any) {
    let message = '***You may not be connected to the internet***';
    if (e instanceof Error) {
      message = `${message}: ${e.message}`;
    }
    throw new ApiError({
      cause: e,
      message,
      fetch: true,
    });
  }
  if (!response.ok) {
    let keyErr = '';
    if (response.status === 400) {
      keyErr = ' ***start.gg API key invalid!***';
    } else if (response.status === 401) {
      keyErr = ' ***start.gg API key expired!***';
    }
    throw new ApiError({
      message: keyErr || response.statusText,
      status: response.status,
    });
  }
  return json;
}

/*
async function unauthenticatedFetchGql(query: string, variables: any) {
  const json = await wrappedFetch('https://www.start.gg/api/-/gql', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'client-version': '20',
    },
    body: JSON.stringify({ query, variables }),
  });
  if (json.errors) {
    throw new ApiError({
      message: json.errors.map((error: any) => error.message).join(', '),
      gqlErrors: json.errors,
    });
  }

  return json.data;
}
*/

async function authenticatedFetchGql(
  key: string,
  query: string,
  variables: any,
) {
  const json = await limiter.schedule(() =>
    wrappedFetch('https://api.start.gg/gql/alpha', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query, variables }),
    }),
  );
  if (json.errors) {
    throw new ApiError({
      message: json.errors.map((error: any) => error.message).join(', '),
      gqlErrors: json.errors,
    });
  }

  const oldSetIds = json.actionRecords?.delete?.sets;
  const newSetIds = json.actionRecords?.update?.sets;
  if (
    Array.isArray(oldSetIds) &&
    oldSetIds.every((deleteSetId) => typeof deleteSetId === 'string') &&
    Array.isArray(newSetIds) &&
    newSetIds.every((updateSetId) => Number.isInteger(updateSetId))
  ) {
    updateSetIds(oldSetIds, newSetIds);
  }

  return json.data;
}

function isRetryableApiError(e: any) {
  if (e instanceof ApiError) {
    if (
      e.fetch ||
      (e.status !== undefined && Math.floor(e.status / 100) === 5)
    ) {
      return true;
    }
  }
  return false;
}

const NO_RETURN_ERROR_MESSAGE = 'no return from start.gg';
function isNoReturnError(e: any) {
  if (e instanceof Error) {
    if (e.message === NO_RETURN_ERROR_MESSAGE) {
      return true;
    }
  }
  return false;
}

let mainWindow: BrowserWindow | undefined;
const idToSlug = new Map<number, string>();
export function startggInit(window: BrowserWindow) {
  mainWindow = window;
  idToSlug.clear();
}

let fatalErrorMessage = '';
export function getFatalErrorMessage() {
  return fatalErrorMessage;
}
function updateWithFatalError(e: Error) {
  let messagePrefix = '';
  if (e instanceof ApiError) {
    if (e.status !== undefined) {
      messagePrefix = `${e.status}: `;
    }
  }
  fatalErrorMessage = `${messagePrefix}${e.message}`;
  if (e instanceof Error && e.stack) {
    fatalErrorMessage += `\n${e.stack}`;
  }
  mainWindow?.webContents.send('fatalError', fatalErrorMessage);
}

let consecutiveErrors = 0;
const syncResult: SyncResult = {
  success: true,
  errorSinceMs: 0,
  lastError: '',
  lastErrorMs: 0,
  lastSuccessMs: 0,
};
export function getSyncResult() {
  return syncResult;
}
function updateSyncResultWithError(e: ApiError) {
  const nowMs = Date.now();
  syncResult.success = false;
  syncResult.lastError = e.message;
  syncResult.lastErrorMs = nowMs;
  if (consecutiveErrors === 0) {
    syncResult.errorSinceMs = nowMs;
  }
  consecutiveErrors += 1;
  mainWindow?.webContents.send('syncResult', syncResult);
}
function updateSyncResultWithSuccess() {
  syncResult.success = true;
  syncResult.lastSuccessMs = Date.now();
  consecutiveErrors = 0;
  fatalErrorMessage = '';
  mainWindow?.webContents.send('fatalError', fatalErrorMessage);
  mainWindow?.webContents.send('syncResult', syncResult);
}

const GET_ADMINED_TOURNAMENTS_QUERY = `
  query TournamentsQuery {
    currentUser {
      tournaments(query: {perPage: 500, filter: {tournamentView: "admin"}}) {
        nodes {
          id
          slug
          name
          startAt
        }
      }
    }
  }
`;
export async function getAdminedTournaments(): Promise<AdminedTournament[]> {
  if (!apiKey) {
    return [];
  }

  try {
    const data = await authenticatedFetchGql(
      apiKey,
      GET_ADMINED_TOURNAMENTS_QUERY,
      {},
    );
    updateSyncResultWithSuccess();
    return (data.currentUser.tournaments.nodes as any[]).map((tournament) => ({
      id: tournament.id,
      slug: tournament.slug.slice(11),
      name: tournament.name,
      isSynced: true,
      startAt: tournament.startAt,
    }));
  } catch (e: any) {
    if (isRetryableApiError(e)) {
      updateSyncResultWithError(e);
    } else {
      updateWithFatalError(e);
    }
    throw e;
  }
}

const TOURNAMENT_PARTICIPANTS_QUERY = `
  query TournamentPlayersQuery($slug: String, $eventIds: [ID], $page: Int) {
    tournament(slug: $slug) {
      participants(query: {page: $page, perPage: 499, filter: {eventIds: $eventIds}}) {
        pageInfo {
          total
          totalPages
        }
        nodes {
          id
          connectedAccounts
          gamerTag
          prefix
          user {
            genderPronoun
            slug
          }
          requiredConnections {
            type
            externalId
            externalUsername
          }
        }
      }
    }
  }
`;
export async function getApiTournament(inSlug: string) {
  if (!apiKey) {
    throw new Error('Please set API key.');
  }

  const json = await wrappedFetch(
    `https://api.start.gg/tournament/${inSlug}?expand[]=event&expand[]=station&expand[]=stream`,
  );
  const { id, slug: apiSlug } = json.entities.tournament;
  const slug = apiSlug.slice(11);
  const tournament: DbTournament = {
    id,
    slug,
    name: json.entities.tournament.name,
    startAt: json.entities.tournament.startAt,
    location: json.entities.tournament.locationDisplayName,
  };
  const events: DbEvent[] = (json.entities.event as any[]).map((event) => ({
    id: event.id,
    tournamentId: id,
    name: event.name,
    slug: event.slug,
    isOnline: event.isOnline ? 1 : 0,
    videogameId: event.videogameId,
  }));
  let stations: DbStation[] = [];
  if (Array.isArray(json.entities.station)) {
    stations = (json.entities.station as any[]).map((station) => ({
      id: station.id,
      tournamentId: station.tournamentId,
      number: station.number,
      streamId: station.streamId,
    }));
  }
  let streams: DbStream[] = [];
  if (Array.isArray(json.entities.stream)) {
    streams = (json.entities.stream as any[]).map((stream) => ({
      id: stream.id,
      tournamentId: stream.tournamentId,
      streamName: stream.streamName,
      streamSource: toStreamSource(stream.streamSource),
    }));
  }
  upsertTournament(tournament, events, stations, streams);

  let page = 1;
  const eventIds = getLoadedEventIds(id);
  let expectedTotal = 0;
  const participants: DbParticipant[] = [];
  // eslint-disable-next-line no-constant-condition
  while (true) {
    // eslint-disable-next-line no-await-in-loop
    const nextData = await authenticatedFetchGql(
      apiKey,
      TOURNAMENT_PARTICIPANTS_QUERY,
      {
        page,
        slug,
        eventIds,
      },
    );
    const { nodes } = nextData.tournament.participants;
    if (Array.isArray(nodes)) {
      participants.push(
        ...nodes.map((participant) => {
          let discordId = '';
          let discordUsername = '';
          if (participant.requiredConnections) {
            const discord = (participant.requiredConnections as any[]).find(
              (rc) => rc.type === 'DISCORD',
            );
            if (discord) {
              discordId = discord.externalId;
              discordUsername = discord.externalUsername;
            }
          }
          return {
            id: participant.id,
            tournamentId: id,
            connectCode: participant.connectedAccounts?.slippi?.value ?? '',
            discordId,
            discordUsername,
            gamerTag: participant.gamerTag,
            prefix: participant.prefix ?? '',
            pronouns: participant.user?.genderPronoun ?? '',
            userSlug: participant.user?.slug?.slice(5) ?? '',
          };
        }),
      );
    }

    expectedTotal = nextData.tournament.participants.pageInfo.total;
    page += 1;
    if (page > nextData.tournament.participants.pageInfo.totalPages) {
      break;
    }
  }
  replaceParticipants(participants);

  const actualTotal = new Set(participants.map((participant) => participant.id))
    .size;
  if (actualTotal !== expectedTotal) {
    throw new ApiError({
      message: `Participants mismatch. Expected: ${expectedTotal}, actual: ${actualTotal}`,
      status: 503,
    });
  }

  return id;
}

function coalescePrereq(set: DbSet, setIdToDbSet: Map<number | string, DbSet>) {
  if (set.entrant1PrereqType === 'bye') {
    if (set.entrant2PrereqType === 'seed') {
      return {
        prereqType: set.entrant2PrereqType,
        prereqId: set.entrant2PrereqId,
        prereqCondition: set.entrant2PrereqCondition,
        prereqStr: set.entrant2PrereqStr,
      };
    }
    if (set.entrant2PrereqType === 'set') {
      const prereqSet = setIdToDbSet.get(set.entrant2PrereqId)!;
      if (
        prereqSet.entrant1PrereqType !== 'bye' &&
        prereqSet.entrant2PrereqType !== 'bye'
      ) {
        return {
          prereqType: set.entrant2PrereqType,
          prereqId: set.entrant2PrereqId,
          prereqCondition: set.entrant2PrereqCondition,
          prereqStr: set.entrant2PrereqStr,
        };
      }
      return coalescePrereq(prereqSet, setIdToDbSet);
    }
  }
  if (set.entrant2PrereqType === 'bye') {
    if (set.entrant1PrereqType === 'seed') {
      return {
        prereqType: set.entrant1PrereqType,
        prereqId: set.entrant1PrereqId,
        prereqCondition: set.entrant1PrereqCondition,
        prereqStr: set.entrant1PrereqStr,
      };
    }
    if (set.entrant1PrereqType === 'set') {
      const prereqSet = setIdToDbSet.get(set.entrant1PrereqId)!;
      if (
        prereqSet.entrant1PrereqType !== 'bye' &&
        prereqSet.entrant2PrereqType !== 'bye'
      ) {
        return {
          prereqType: set.entrant1PrereqType,
          prereqId: set.entrant1PrereqId,
          prereqCondition: set.entrant1PrereqCondition,
          prereqStr: set.entrant1PrereqStr,
        };
      }
      return coalescePrereq(prereqSet, setIdToDbSet);
    }
  }
  throw new Error(
    `coalescePrereq: ${set.entrant1PrereqType}, ${set.entrant2PrereqType}`,
  );
}

function dbSetsFromApiSets(
  apiSets: any[],
  tournamentId: number,
  bracketType: number,
) {
  const idToDEOrdinal = new Map<number, number>();
  let roundMax = 0;
  const reachableSets = apiSets.filter((set) => !set.unreachable);
  if (bracketType === 2) {
    const setIdToApiSet = new Map<number, any>(
      reachableSets.map((apiSet) => [apiSet.id, apiSet]),
    );

    const stack: any[] = [];
    const winnersQueue: any[] = [];
    let losersQueue: any[] = [];
    const gfs = reachableSets
      .filter((set) => set.isGF)
      .sort((setA, setB) => setB.round - setA.round);
    if (gfs.length === 2) {
      stack.push(gfs[0]);
      stack.push(gfs[1]);
      // queue losers finals
      if (gfs[1].entrant2PrereqType === 'set') {
        losersQueue.push(setIdToApiSet.get(gfs[1].entrant2PrereqId));
      }
    } else {
      reachableSets
        .filter((set) => set.wProgressionSeedId && set.lProgressionSeedId)
        .forEach((set) => {
          stack.push(set);
        });
      reachableSets
        .filter((set) => set.wProgressionSeedId && set.round < 0)
        .sort((setA, setB) => setA.round - setB.round)
        .forEach((set) => {
          losersQueue.push(set);
        });
    }

    while (losersQueue.length > 0) {
      const newLosersQueue: any[] = [];
      while (losersQueue.length > 0) {
        const curr = losersQueue.shift();
        stack.push(curr);

        if (curr.entrant1PrereqType === 'set') {
          const pushSet = setIdToApiSet.get(curr.entrant1PrereqId);
          if (curr.entrant1PrereqCondition === 'winner') {
            newLosersQueue.push(pushSet);
          } else {
            winnersQueue.push(pushSet);
          }
        }
        if (curr.entrant2PrereqType === 'set') {
          const pushSet = setIdToApiSet.get(curr.entrant2PrereqId);
          if (curr.entrant2PrereqCondition === 'winner') {
            newLosersQueue.push(pushSet);
          } else {
            winnersQueue.push(pushSet);
          }
        }
      }
      while (winnersQueue.length > 0) {
        const curr = winnersQueue.shift();
        stack.push(curr);
      }
      losersQueue = newLosersQueue;
    }

    for (let i = 0; i < stack.length; i += 1) {
      idToDEOrdinal.set(stack[i].id, -i);
    }
  } else {
    roundMax = reachableSets
      .map((apiSet) => apiSet.round)
      .reduce((previous, current) => Math.max(previous, current), 0);
  }
  const setIdToDbSet = new Map<number | string, DbSet>();
  const games: DbSetGame[] = [];
  apiSets
    .filter(
      (set) =>
        !set.unreachable &&
        !(set.entrant1PrereqType === 'bye' && set.entrant2PrereqType === 'bye'),
    )
    .map((set): DbSet => {
      let { entrant1Score } = set;
      let { entrant2Score } = set;
      if (Array.isArray(set.games) && (set.games as any[]).length > 0) {
        entrant1Score = 0;
        entrant2Score = 0;
        games.push(
          ...(set.games as any[])
            .filter((game: any) => game.state === 3)
            .map((game: any): DbSetGame => {
              if (game.winnerId === game.entrant1Id) {
                entrant1Score += 1;
              } else if (game.winnerId === game.entrant2Id) {
                entrant2Score += 1;
              }
              return {
                id: game.id,
                setId: game.setId,
                eventId: set.eventId,
                orderNum: game.orderNum,
                entrant1Score: game.entrant1P1Stocks,
                entrant2Score: game.entrant2P1Stocks,
                stageId: game.stageId,
                state: game.state,
                updatedAt: game.updatedAt,
                winnerId: game.winnerId,
              };
            }),
        );
      }
      return {
        id: 0, // automatically assigned
        setId: set.id,
        phaseGroupId: set.phaseGroupId,
        phaseId: set.phaseId,
        eventId: set.eventId,
        fullRoundText: set.fullRoundText,
        identifier: set.identifier,
        bestOf: set.bestOf,
        round: set.round,
        entrant1PrereqType: set.entrant1PrereqType,
        entrant1PrereqId: set.entrant1PrereqId,
        entrant1PrereqCondition: set.entrant1PrereqCondition,
        entrant2PrereqType: set.entrant2PrereqType,
        entrant2PrereqId: set.entrant2PrereqId,
        entrant2PrereqCondition: set.entrant2PrereqCondition,
        wProgressionSeedId: set.wProgressionSeedId,
        lProgressionSeedId: set.lProgressionSeedId,
        state: set.state,
        entrant1Score,
        entrant2Score,
        winnerId: set.winnerId,
        updatedAt: set.updatedAt,
        startedAt: set.startedAt,
        completedAt: set.completedAt,
        stationId: set.stationId,
        streamId: set.streamId,
        // correct placeholder entrantIds
        entrant1Id: Number.isInteger(set.entrant1Id) ? set.entrant1Id : null,
        entrant2Id: Number.isInteger(set.entrant2Id) ? set.entrant2Id : null,
        // fill in fields that may be missing
        entrant1PrereqStr:
          set.entrant1PrereqStr === undefined ? null : set.entrant1PrereqStr,
        entrant2PrereqStr:
          set.entrant2PrereqStr === undefined ? null : set.entrant2PrereqStr,
        wProgressingPhaseGroupId:
          set.wProgressingPhaseGroupId === undefined
            ? null
            : set.wProgressingPhaseGroupId,
        wProgressingPhaseId:
          set.wProgressingPhaseId === undefined
            ? null
            : set.wProgressingPhaseId,
        wProgressingName:
          set.wProgressingName === undefined ? null : set.wProgressingName,
        lProgressingPhaseGroupId:
          set.lProgressingPhaseGroupId === undefined
            ? null
            : set.lProgressingPhaseGroupId,
        lProgressingPhaseId:
          set.lProgressingPhaseId === undefined
            ? null
            : set.lProgressingPhaseId,
        lProgressingName:
          set.lProgressingName === undefined ? null : set.lProgressingName,
        // computed here
        tournamentId,
        ordinal: idToDEOrdinal.get(set.id) ?? set.round - roundMax,
        syncState: SyncState.SYNCED,
      };
    })
    .forEach((set) => {
      setIdToDbSet.set(set.setId, set);
    });

  // coalesce byes
  const sets: DbSet[] = [];
  Array.from(setIdToDbSet.values()).forEach((dbSet) => {
    if (
      dbSet.entrant1PrereqType === 'bye' ||
      dbSet.entrant2PrereqType === 'bye'
    ) {
      return;
    }
    if (dbSet.entrant1PrereqType === 'set') {
      const prereqSet1 = setIdToDbSet.get(dbSet.entrant1PrereqId)!;
      if (
        prereqSet1.entrant1PrereqType === 'bye' ||
        prereqSet1.entrant2PrereqType === 'bye'
      ) {
        const { prereqType, prereqId, prereqCondition, prereqStr } =
          coalescePrereq(prereqSet1, setIdToDbSet);
        dbSet.entrant1PrereqType = prereqType;
        dbSet.entrant1PrereqId = prereqId;
        dbSet.entrant1PrereqCondition = prereqCondition;
        dbSet.entrant1PrereqStr = prereqStr;
      }
    }
    if (dbSet.entrant2PrereqType === 'set') {
      const prereqSet2 = setIdToDbSet.get(dbSet.entrant2PrereqId)!;
      if (
        prereqSet2.entrant1PrereqType === 'bye' ||
        prereqSet2.entrant2PrereqType === 'bye'
      ) {
        const { prereqType, prereqId, prereqCondition, prereqStr } =
          coalescePrereq(prereqSet2, setIdToDbSet);
        dbSet.entrant2PrereqType = prereqType;
        dbSet.entrant2PrereqId = prereqId;
        dbSet.entrant2PrereqCondition = prereqCondition;
        dbSet.entrant2PrereqStr = prereqStr;
      }
    }
    sets.push(dbSet);
  });
  return { sets, games };
}

const PHASE_SEEDS_QUERY = `
  query phaseSeeds($phaseId: ID, $page: Int) {
    phase(id: $phaseId) {
      seeds(query: {page: $page, perPage: 249}) {
        pageInfo {
          totalPages
        }
        nodes {
          id
          phaseGroup {
            id
          }
          seedNum
          groupSeedNum
          placeholderName
          progressionSource {
            originPlacement
            originPhaseGroup {
              id
            }
          }
          entrant {
            id
          }
        }
      }
    }
  }
`;
async function getSeeds(
  phaseIds: number[],
  eventId: number,
  tournamentId: number,
): Promise<DbSeed[]> {
  if (!apiKey) {
    throw new Error('Please set API key.');
  }

  const seeds: DbSeed[] = [];
  for (const phaseId of phaseIds) {
    let page = 1;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      // eslint-disable-next-line no-await-in-loop
      const nextData = await authenticatedFetchGql(apiKey, PHASE_SEEDS_QUERY, {
        phaseId,
        page,
      });
      const { nodes } = nextData.phase.seeds;
      if (Array.isArray(nodes)) {
        seeds.push(
          ...nodes.map(
            (node): DbSeed => ({
              id: node.id,
              poolId: node.phaseGroup.id,
              phaseId,
              eventId,
              tournamentId,
              seedNum: node.seedNum,
              groupSeedNum: node.groupSeedNum,
              placeholderName: node.placeholderName,
              originPlacement: node.progressionSource?.originPlacement ?? null,
              originPoolId: node.progressionSource?.originPhaseGroup.id ?? null,
              entrantId: node.entrant?.id ?? null,
            }),
          ),
        );
      }
      page += 1;
      if (page > nextData.phase.seeds.pageInfo.totalPages) {
        break;
      }
    }
  }
  return seeds;
}

async function refreshEvent(tournamentId: number, eventId: number) {
  const phases: DbPhase[] = [];
  const pools: DbPool[] = [];
  const entrants: DbEntrant[] = [];
  const entrantIdToParticipantIds = new Map<number, number[]>();
  const eventJson = await wrappedFetch(
    `https://api.start.gg/event/${eventId}?expand[]=phase&expand[]=groups&expand[]=entrants`,
  );
  eventJson.entities.phase.forEach((phase: any) => {
    phases.push({
      id: phase.id,
      eventId,
      tournamentId,
      name: phase.name,
      phaseOrder: phase.phaseOrder,
    });
  });
  eventJson.entities.groups.forEach((group: any) => {
    const tiebreakOrder = Array.isArray(group.tiebreakOrder)
      ? (group.tiebreakOrder as any[])
      : [];
    pools.push({
      id: group.id,
      waveId: group.waveId,
      phaseId: group.phaseId,
      eventId,
      tournamentId,
      name: group.displayIdentifier,
      bracketType: group.groupTypeId,
      state: group.state,
      winnersTargetPhaseId: group.winnersTargetPhaseId,
      tiebreakMethod1: tiebreakOrder[0] ? tiebreakOrder[0].type : null,
      tiebreakMethod2: tiebreakOrder[1] ? tiebreakOrder[1].type : null,
      tiebreakMethod3: tiebreakOrder[2] ? tiebreakOrder[2].type : null,
    });
  });
  if (Array.isArray(eventJson.entities.entrants)) {
    eventJson.entities.entrants.forEach((entrant: any) => {
      entrants.push({
        id: entrant.id,
        tournamentId,
        eventId: entrant.eventId,
        name: entrant.name,
      });
      entrantIdToParticipantIds.set(entrant.id, entrant.participantIds);
    });
  }

  const sets: DbSet[] = [];
  const games: DbSetGame[] = [];
  const seeds = (
    await Promise.all([
      getSeeds(
        phases.map((phase) => phase.id),
        eventId,
        tournamentId,
      ),
      ...pools
        .map((pool) => pool.id)
        .map(async (id) => {
          const poolJson = await wrappedFetch(
            `https://api.start.gg/phase_group/${id}?expand[]=sets&bustCache=true`,
          );
          if (poolJson.entities.sets instanceof Array) {
            const setsAndGames = dbSetsFromApiSets(
              poolJson.entities.sets,
              tournamentId,
              poolJson.entities.groups.groupTypeId,
            );
            sets.push(...setsAndGames.sets);
            games.push(...setsAndGames.games);
          }
        }),
    ])
  )[0];
  updateEvent(
    tournamentId,
    eventId,
    phases,
    pools,
    entrants,
    entrantIdToParticipantIds,
    seeds,
    sets,
    games,
  );
}

const UPDATE_SET_INNER = `
  updatedAt
`;
const RESET_SET_MUTATION = `
  mutation resetSet($setId: ID!) {
    resetSet(setId: $setId) {${UPDATE_SET_INNER}}
  }
`;
const RESET_SET_RECURSIVE_MUTATION = `
  mutation resetSet($setId: ID!) {
    resetSet(setId: $setId, resetDependentSets: true) {${UPDATE_SET_INNER}}
  }
`;
async function resetSet(
  setId: number | string,
  recursive: boolean,
): Promise<number> {
  if (!apiKey) {
    throw new Error('Please set API key.');
  }

  const data = await authenticatedFetchGql(
    apiKey,
    recursive ? RESET_SET_RECURSIVE_MUTATION : RESET_SET_MUTATION,
    { setId },
  );
  if (!data.resetSet) {
    throw new Error(NO_RETURN_ERROR_MESSAGE);
  }
  return data.resetSet.updatedAt;
}

const ASSIGN_SET_STATION_MUTATION = `
  mutation assignSetStation($setId: ID!, $stationId: ID!) {
    assignStation(setId: $setId, stationId: $stationId) {${UPDATE_SET_INNER}}
  }
`;
async function assignSetStation(
  setId: number | string,
  stationId: number,
): Promise<number> {
  if (!apiKey) {
    throw new Error('Please set API key.');
  }

  const data = await authenticatedFetchGql(
    apiKey,
    ASSIGN_SET_STATION_MUTATION,
    {
      setId,
      stationId,
    },
  );
  if (!data.assignStation) {
    throw new Error(NO_RETURN_ERROR_MESSAGE);
  }
  return data.assignStation.updatedAt;
}

const UNASSIGN_SET_STATION_MUTATION = `
  mutation unassignSetStation($setId: ID!) {
    unassignStation(setId: $setId) {${UPDATE_SET_INNER}}
  }
`;
async function unassignSetStation(setId: number | string): Promise<number> {
  if (!apiKey) {
    throw new Error('Please set API key.');
  }

  const data = await authenticatedFetchGql(
    apiKey,
    UNASSIGN_SET_STATION_MUTATION,
    { setId },
  );
  if (!data.unassignStation) {
    throw new Error(NO_RETURN_ERROR_MESSAGE);
  }
  return data.unassignStation.updatedAt;
}

const ASSIGN_SET_STREAM_MUTATION = `
  mutation assignSetStream($setId: ID!, $streamId: ID!) {
    assignStream(setId: $setId, streamId: $streamId) {${UPDATE_SET_INNER}}
  }
`;
async function assignSetStream(
  setId: number | string,
  streamId: number,
): Promise<number> {
  if (!apiKey) {
    throw new Error('Please set API key.');
  }

  const data = await authenticatedFetchGql(apiKey, ASSIGN_SET_STREAM_MUTATION, {
    setId,
    streamId,
  });
  if (!data.assignStream) {
    throw new Error(NO_RETURN_ERROR_MESSAGE);
  }
  return data.assignStream.updatedAt;
}

const UNASSIGN_SET_STREAM_MUTATION = `
  mutation unassignSetStream($setId: ID!) {
    unassignStream(setId: $setId) {${UPDATE_SET_INNER}}
  }
`;
async function unassignSetStream(setId: number | string): Promise<number> {
  if (!apiKey) {
    throw new Error('Please set API key.');
  }

  const data = await authenticatedFetchGql(
    apiKey,
    UNASSIGN_SET_STREAM_MUTATION,
    { setId },
  );
  if (!data.unassignStream) {
    throw new Error(NO_RETURN_ERROR_MESSAGE);
  }
  return data.unassignStream.updatedAt;
}

const CALL_SET_MUTATION = `
  mutation callSet($setId: ID!) {
    markSetCalled(setId: $setId) {${UPDATE_SET_INNER}}
  }
`;
async function callSet(setId: number | string): Promise<number> {
  if (!apiKey) {
    throw new Error('Please set API key.');
  }

  const data = await authenticatedFetchGql(apiKey, CALL_SET_MUTATION, {
    setId,
  });
  if (!data.markSetCalled) {
    throw new Error(NO_RETURN_ERROR_MESSAGE);
  }
  return data.markSetCalled.updatedAt;
}

const START_SET_MUTATION = `
  mutation startSet($setId: ID!) {
    markSetInProgress(setId: $setId) {${UPDATE_SET_INNER}}
  }
`;
async function startSet(setId: number | string): Promise<number> {
  if (!apiKey) {
    throw new Error('Please set API key.');
  }

  const data = await authenticatedFetchGql(apiKey, START_SET_MUTATION, {
    setId,
  });
  if (!data.markSetInProgress) {
    throw new Error(NO_RETURN_ERROR_MESSAGE);
  }
  return data.markSetInProgress.updatedAt;
}

const REPORT_SET_MUTATION = `
  mutation reportSet($setId: ID!, $winnerId: ID, $isDQ: Boolean, $gameData: [BracketSetGameDataInput]) {
    reportBracketSet(
      setId: $setId
      winnerId: $winnerId
      isDQ: $isDQ
      gameData: $gameData
    ) {${UPDATE_SET_INNER}}
  }
`;
async function reportSet(
  setId: number | string,
  winnerId: number,
  isDQ: boolean,
  gameData: ApiGameData[],
): Promise<number> {
  if (!apiKey) {
    throw new Error('Please set API key.');
  }

  const data = await authenticatedFetchGql(apiKey, REPORT_SET_MUTATION, {
    setId,
    winnerId,
    isDQ,
    gameData,
  });
  if (!data.reportBracketSet || !Array.isArray(data.reportBracketSet)) {
    throw new Error(NO_RETURN_ERROR_MESSAGE);
  }
  return Math.min(...data.reportBracketSet.map((obj: any) => obj.updatedAt));
}

const UPDATE_SET_MUTATION = `
  mutation updateSet($setId: ID!, $winnerId: ID, $isDQ: Boolean, $gameData: [BracketSetGameDataInput]) {
    updateBracketSet(
      setId: $setId
      winnerId: $winnerId
      isDQ: $isDQ
      gameData: $gameData
    ) {${UPDATE_SET_INNER}}
  }
`;
async function updateSet(
  setId: number | string,
  winnerId: number,
  isDQ: boolean,
  gameData: ApiGameData[],
): Promise<number> {
  if (!apiKey) {
    throw new Error('Please set API key.');
  }

  const data = await authenticatedFetchGql(apiKey, UPDATE_SET_MUTATION, {
    setId,
    winnerId,
    isDQ,
    gameData,
  });
  if (!data.updateBracketSet) {
    throw new Error(NO_RETURN_ERROR_MESSAGE);
  }
  return data.updateBracketSet.updatedAt;
}

const emitter = new EventEmitter();
export function onTransaction(callback: () => void) {
  emitter.removeAllListeners();
  emitter.addListener('transaction', callback);
}

let timeout: NodeJS.Timeout | null = null;
function tryNextTransaction(id: number, slug: string) {
  return lock.acquire(KEY, async (release) => {
    if (timeout) {
      clearTimeout(timeout);
      timeout = null;
    }
    try {
      mainWindow?.webContents.send('refreshing', true);
      await getApiTournament(slug);
      await Promise.all(
        getLoadedEventIds().map((eventId) => refreshEvent(id, eventId)),
      );
      emitter.emit('transaction');
      updateSyncResultWithSuccess();

      let transaction = getNextTransaction();
      if (transaction) {
        // eslint-disable-next-line no-constant-condition
        while (true) {
          let updatedAt = 0;
          if (transaction.type === TransactionType.RESET) {
            try {
              updatedAt = await resetSet(
                transaction.setId,
                transaction.isRecursive,
              );
            } catch (e: any) {
              if (
                e instanceof ApiError &&
                e.gqlErrors.some((gqlError) =>
                  gqlError.message.startsWith('Set not found for id: '),
                )
              ) {
                markTransactionConflict(
                  transaction.transactionNum,
                  ConflictReason.SET_NOT_FOUND,
                );
              } else if (
                e instanceof ApiError &&
                e.gqlErrors.some(
                  (gqlError) =>
                    gqlError.message.startsWith(
                      'Resetting this set will also reset ',
                    ) &&
                    gqlError.message.endsWith(
                      ' dependent sets. Please pass the argument resetDependentSets: true to this call in order to reset all dependent sets.',
                    ),
                )
              ) {
                markTransactionConflict(
                  transaction.transactionNum,
                  ConflictReason.RESET_DEPENDENT_SETS,
                );
              } else if (isNoReturnError(e)) {
                deleteTransaction(transaction.transactionNum);
              } else {
                throw e;
              }
            }
          } else if (transaction.type === TransactionType.ASSIGN_STATION) {
            try {
              updatedAt =
                transaction.stationId === 0
                  ? await unassignSetStation(transaction.setId)
                  : await assignSetStation(
                      transaction.setId,
                      transaction.stationId,
                    );
            } catch (e: any) {
              if (
                e instanceof ApiError &&
                e.gqlErrors.some((gqlError) =>
                  gqlError.message.startsWith('Set not found for id: '),
                )
              ) {
                markTransactionConflict(
                  transaction.transactionNum,
                  ConflictReason.SET_NOT_FOUND,
                );
              } else if (isNoReturnError(e)) {
                deleteTransaction(transaction.transactionNum);
              } else {
                throw e;
              }
            }
          } else if (transaction.type === TransactionType.ASSIGN_STREAM) {
            try {
              updatedAt =
                transaction.streamId === 0
                  ? await unassignSetStream(transaction.setId)
                  : await assignSetStream(
                      transaction.setId,
                      transaction.streamId,
                    );
            } catch (e: any) {
              if (
                e instanceof ApiError &&
                e.gqlErrors.some((gqlError) =>
                  gqlError.message.startsWith('Set not found for id: '),
                )
              ) {
                markTransactionConflict(
                  transaction.transactionNum,
                  ConflictReason.SET_NOT_FOUND,
                );
              } else if (isNoReturnError(e)) {
                deleteTransaction(transaction.transactionNum);
              } else {
                throw e;
              }
            }
          } else if (transaction.type === TransactionType.CALL) {
            try {
              updatedAt = await callSet(transaction.setId);
            } catch (e: any) {
              if (
                e instanceof ApiError &&
                e.gqlErrors.some((gqlError) =>
                  gqlError.message.startsWith('Set not found for id: '),
                )
              ) {
                markTransactionConflict(
                  transaction.transactionNum,
                  ConflictReason.SET_NOT_FOUND,
                );
              } else if (
                e instanceof ApiError &&
                e.gqlErrors.some(
                  (gqlError) =>
                    gqlError.message ===
                    'Cannot mark set called that is already completed.',
                )
              ) {
                deleteTransaction(transaction.transactionNum);
              } else if (
                e instanceof ApiError &&
                e.gqlErrors.some(
                  (gqlError) =>
                    gqlError.message ===
                    "This set can't be reported until all entrants are filled",
                )
              ) {
                markTransactionConflict(
                  transaction.transactionNum,
                  ConflictReason.MISSING_ENTRANTS,
                );
              } else if (isNoReturnError(e)) {
                deleteTransaction(transaction.transactionNum);
              } else {
                throw e;
              }
            }
          } else if (transaction.type === TransactionType.START) {
            try {
              updatedAt = await startSet(transaction.setId);
            } catch (e: any) {
              if (
                e instanceof ApiError &&
                e.gqlErrors.some((gqlError) =>
                  gqlError.message.startsWith('Set not found for id: '),
                )
              ) {
                markTransactionConflict(
                  transaction.transactionNum,
                  ConflictReason.SET_NOT_FOUND,
                );
              } else if (
                e instanceof ApiError &&
                e.gqlErrors.some(
                  (gqlError) => gqlError.message === 'Set is already started',
                )
              ) {
                deleteTransaction(transaction.transactionNum);
              } else if (
                e instanceof ApiError &&
                e.gqlErrors.some(
                  (gqlError) =>
                    gqlError.message ===
                    "This set can't be reported until all entrants are filled",
                )
              ) {
                markTransactionConflict(
                  transaction.transactionNum,
                  ConflictReason.MISSING_ENTRANTS,
                );
              } else if (isNoReturnError(e)) {
                deleteTransaction(transaction.transactionNum);
              } else {
                throw e;
              }
            }
          } else if (transaction.type === TransactionType.REPORT) {
            if (transaction.isUpdate) {
              try {
                updatedAt = await updateSet(
                  transaction.setId,
                  transaction.winnerId,
                  transaction.isDQ,
                  transaction.gameData,
                );
              } catch (e: any) {
                if (
                  e instanceof ApiError &&
                  e.gqlErrors.some((gqlError) =>
                    gqlError.message.startsWith('Set not found for id: '),
                  )
                ) {
                  markTransactionConflict(
                    transaction.transactionNum,
                    ConflictReason.SET_NOT_FOUND,
                  );
                } else if (
                  e instanceof ApiError &&
                  e.gqlErrors.some(
                    (gqlError) =>
                      gqlError.message ===
                      'Set winner cannot be changed with this function. Use resetSet/reportBracketSet mutations instead.',
                  )
                ) {
                  try {
                    updatedAt = await reportSet(
                      transaction.setId,
                      transaction.winnerId,
                      transaction.isDQ,
                      transaction.gameData,
                    );
                  } catch (e2: any) {
                    if (
                      e2 instanceof ApiError &&
                      e2.gqlErrors.some(
                        (gqlError) =>
                          gqlError.message ===
                          'Cannot report completed set via API.',
                      )
                    ) {
                      markTransactionConflict(
                        transaction.transactionNum,
                        ConflictReason.UPDATE_CHANGE_WINNER,
                      );
                    } else if (
                      e2 instanceof ApiError &&
                      e2.gqlErrors.some(
                        (gqlError) =>
                          gqlError.message ===
                          "This set can't be reported until all entrants are filled",
                      )
                    ) {
                      markTransactionConflict(
                        transaction.transactionNum,
                        ConflictReason.MISSING_ENTRANTS,
                      );
                    } else if (isNoReturnError(e2)) {
                      deleteTransaction(transaction.transactionNum);
                    } else {
                      throw e2;
                    }
                  }
                } else if (isNoReturnError(e)) {
                  deleteTransaction(transaction.transactionNum);
                } else {
                  throw e;
                }
              }
            } else {
              try {
                updatedAt = await reportSet(
                  transaction.setId,
                  transaction.winnerId,
                  transaction.isDQ,
                  transaction.gameData,
                );
              } catch (e: any) {
                if (
                  e instanceof ApiError &&
                  e.gqlErrors.some((gqlError) =>
                    gqlError.message.startsWith('Set not found for id: '),
                  )
                ) {
                  markTransactionConflict(
                    transaction.transactionNum,
                    ConflictReason.SET_NOT_FOUND,
                  );
                } else if (
                  e instanceof ApiError &&
                  e.gqlErrors.some(
                    (gqlError) =>
                      gqlError.message ===
                      'Cannot report completed set via API.',
                  )
                ) {
                  markTransactionConflict(
                    transaction.transactionNum,
                    ConflictReason.REPORT_COMPLETED,
                  );
                } else if (
                  e instanceof ApiError &&
                  e.gqlErrors.some(
                    (gqlError) =>
                      gqlError.message ===
                      "This set can't be reported until all entrants are filled",
                  )
                ) {
                  markTransactionConflict(
                    transaction.transactionNum,
                    ConflictReason.MISSING_ENTRANTS,
                  );
                } else if (isNoReturnError(e)) {
                  deleteTransaction(transaction.transactionNum);
                } else {
                  throw e;
                }
              }
            }
          } else {
            throw new Error('unreachable');
          }
          if (updatedAt !== 0) {
            finalizeTransaction(transaction.transactionNum, updatedAt);
          }
          if (
            transaction.type === TransactionType.RESET &&
            transaction.isRecursive
          ) {
            await getApiTournament(slug);
            await Promise.all(
              getLoadedEventIds().map((eventId) => refreshEvent(id, eventId)),
            );
          }
          emitter.emit('transaction');
          updateSyncResultWithSuccess();

          transaction = getNextTransaction();
          if (!transaction) {
            break;
          }
        }
      }
      timeout = setTimeout(() => {
        tryNextTransaction(id, slug);
      }, 12000);
    } catch (e: any) {
      if (isRetryableApiError(e)) {
        updateSyncResultWithError(e);
        const timeoutS = Math.min(2 ** (consecutiveErrors - 1), 64);
        timeout = setTimeout(() => {
          tryNextTransaction(id, slug);
        }, timeoutS * 1000);
      } else {
        updateWithFatalError(e);
      }
    } finally {
      mainWindow?.webContents.send('refreshing', false);
      release();
    }
  });
}

export function waitAndTry(id: number) {
  const slug = idToSlug.get(id);
  if (!slug) {
    throw new Error(`tournamentId not found ${id}`);
  }

  return new Promise<void>((resolve) => {
    lock.acquire(KEY, async (release) => {
      if (timeout) {
        clearTimeout(timeout);
        timeout = null;
      }
      release();
      await tryNextTransaction(id, slug);
      resolve();
    });
  });
}

export function maybeTryNow(id: number) {
  const slug = idToSlug.get(id);
  if (!slug) {
    throw new Error(`tournamentId not found ${id}`);
  }

  if (!lock.isBusy(KEY)) {
    if (timeout) {
      clearTimeout(timeout);
      timeout = null;
    }
    tryNextTransaction(id, slug);
  }
}

export function startRefreshingTournament(id: number, slug: string) {
  idToSlug.set(id, slug);
  lock.acquire(KEY, (release) => {
    if (timeout) {
      clearTimeout(timeout);
      timeout = null;
    }
    release();
    tryNextTransaction(id, slug);
  });
}

export function stopRefreshingTournament() {
  lock.acquire(KEY, (release) => {
    if (timeout) {
      clearTimeout(timeout);
      timeout = null;
    }
    release();
  });
}

export async function upgradePreviewSets(previewSetIds: string[]) {
  if (!apiKey) {
    throw new Error('Please set API key.');
  }

  while (previewSetIds.length > 0) {
    const mutationPreivewSetIds = previewSetIds.slice(0, 500);
    const inner = mutationPreivewSetIds.map(
      (setId) => `
      setId${setId}: reportBracketSet(setId: "${setId}") { id }`,
    );
    const mutation = `mutation UpgradeMutation {${inner}}`;
    await authenticatedFetchGql(apiKey, mutation, {});
    previewSetIds.splice(0, 500);
  }
}
