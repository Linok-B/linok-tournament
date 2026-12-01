import { requestMatchmaking } from '../matchmakers/matchmakerBridge.js';
import { computeSigmoidPenaltyMatrix } from '../matchmakers/sigmoidDecay.js';
import { calculateTiebreakers } from '../systems/tiebreakers.js';
import { openSearchFallbackModal } from '../../ui/searchFallbackModal.js';
import { optimizeMatchColors } from '../systems/colorOptimizer.js';
import { optimizeMatchOrder } from '../systems/matchOptimizer.js';
import { checkStorageHealth } from '../../ui/storageGuard.js';

// Mulberry32 32-bit deterministic PRNG
function createSeededRNG(seed) {
    return function() {
        let t = seed += 0x6D2B79F5;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function stringToSeed(str) {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        hash = (Math.imul(31, hash) + str.charCodeAt(i)) | 0;
    }
    return (hash >>> 0);
}

function seededFisherYatesShuffle(arr, seed) {
    const rng = createSeededRNG(seed);
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
}

export function initStage(players, config) {
    const isDPW = config.type === "dpw_swiss";
    const mode = config.round1Mode || (isDPW ? "team_score" : "sequential");

    const seededPlayers = [...players].sort((a, b) => {
        if (isDPW && mode === "team_score") {
            const tsA = a.metadata?.dpwTS ?? 0;
            const tsB = b.metadata?.dpwTS ?? 0;
            if (tsB !== tsA) return tsB - tsA; // Highest TS first
        }
        return a.seed - b.seed; // Ties broken by seed (or default sort for other modes I guess?)
    });

    const defaultRounds = Math.ceil(Math.log2(seededPlayers.length));
    const maxRounds = config.maxRounds || defaultRounds;
    
    const n = seededPlayers.length;
    let pairs = [];

    if (mode === "folded") {
        // 1 vs N, 2 vs N-1, ...
        for (let i = 0; i < Math.floor(n / 2); i++) {
            pairs.push([seededPlayers[i], seededPlayers[n - 1 - i]]);
        }
        if (n % 2 !== 0) {
            pairs.push([seededPlayers[Math.floor(n / 2)], null]); // Middle gets Bye
        }
    } else if (mode === "halves") {
        // 1 vs N/2+1, 2 vs N/2+2, ...
        const half = Math.ceil(n / 2);
        for (let i = 0; i < Math.floor(n / 2); i++) {
            pairs.push([seededPlayers[i], seededPlayers[half + i]]);
        }
        if (n % 2 !== 0) {
            pairs.push([seededPlayers[half - 1], null]);
        }
    } else {
        // Sequential (Default): 1 vs 2, 3 vs 4, ...
        for (let i = 0; i < n; i += 2) {
            pairs.push([seededPlayers[i], seededPlayers[i + 1] || null]);
        }
    }

    let matches = [];
    pairs.forEach(([p1, p2]) => {
        matches.push({
            id: crypto.randomUUID(),
            round: 1,
            player1: p1,
            player2: p2,
            score1: 0, score2: 0,
            winner: p2 === null ? p1 : null,
            isBye: p2 === null
        });
    });

    return {
        type: config.type || (isDPW ? "dpw_swiss" : "swiss"),
        totalRounds: maxRounds,
        rounds: [matches],
        pastMatchups: [],
        isComplete: false
    };
}

export async function advanceStage(stageData, config, allPlayers) {
    const isDPW = config.type === "dpw_swiss";
    const currentRoundNum = stageData.rounds.length;
    const lastRound = stageData.rounds[currentRoundNum - 1];

    if (!stageData.playersWithByes) stageData.playersWithByes = [];
    if (!stageData.playedBitmasks) stageData.playedBitmasks = {};
    if (!stageData.pastMatchups) stageData.pastMatchups = [];

    // Collect completed round matchups locally first (do NOT mutate stageData before async awaits)
    const roundByeIds = [];
    const roundMatchupKeys = [];
    lastRound.forEach(m => {
        if (m.isBye && m.player1) {
            roundByeIds.push(m.player1.id);
        } else if (m.player1 && m.player2) {
            roundMatchupKeys.push(`${m.player1.id}-${m.player2.id}`);
            roundMatchupKeys.push(`${m.player2.id}-${m.player1.id}`);
        }
    });

    if (currentRoundNum >= stageData.totalRounds) {
        stageData.playersWithByes.push(...roundByeIds);
        stageData.pastMatchups.push(...roundMatchupKeys);
        stageData.isComplete = true;
        return stageData;
    }

    const activePlayerIds = lastRound.flatMap(m => [m.player1?.id, m.player2?.id]).filter(id => id);
    let playersToPair = allPlayers.filter(p => activePlayerIds.includes(p.id));

    // 1. PIPELINE: Fisher-Yates -> Sort by Pairing Basis -> Tiebreakers
    const isFY = config.orderMode !== "og";
    if (isFY) {
        const roundSeed = (stringToSeed(stageData.id || "swiss_stage") + (currentRoundNum + 1) * 1398269) >>> 0;
        seededFisherYatesShuffle(playersToPair, roundSeed);
    }

    // Determine active tiebreaker rules for matchmaking
    let pairingRules = [];
    if (config.inheritTiebreakers === true) {
        pairingRules = [...(config.tiebreakers || [])];
    } else if (config.pairingTiebreakers) {
        pairingRules = [...config.pairingTiebreakers];
    } else {
        pairingRules = isDPW ? ["team_score"] : []; // Default w/ TS breaks ties in DPW rating
    }

    if (isDPW) {
        // Ensure DPW rating is strictly primary
        pairingRules = ["dpw_rating", ...pairingRules.filter(r => r !== "dpw_rating")];
    } else {
        // Ensure primary pairing basis is first
        const basis = config.swissPairingBasis || "match_points";
        const primaryRule = basis === "game_points" ? "game_points" : (basis === "dpw_rating" ? "dpw_rating" : "points");
        pairingRules = [primaryRule, ...pairingRules.filter(r => r !== primaryRule)];
    }

    const sortFn = calculateTiebreakers(allPlayers, [ { data: stageData, config: config } ]);
    playersToPair.sort((a, b) => sortFn(a, b, pairingRules));

    // 2. Odd player count: append Dummy Bye Player™
    const isOdd = (playersToPair.length % 2 !== 0);
    const hasDummy = isOdd && config.pairingAlgorithm !== "plain_greedy";
    
    let pairingPool = [...playersToPair];
    let dummyIndex = -1;

    if (hasDummy) {
        dummyIndex = pairingPool.length;
        const dummyStats = isDPW ? { dpwRating: -Infinity } : { points: -Infinity };
        pairingPool.push({ id: "__BYE_DUMMY__", name: "BYE", isDummy: true, stats: dummyStats });
    }

    const N = pairingPool.length;
    const W = Math.ceil(N / 64);
    const ranks = Array.from({ length: N }, (_, i) => i);
    const playedMatrix = Array.from({ length: N }, () => new Array(W).fill(0n));

    // Phased swiss architecture (Phase Length = N - 1 rounds)
    const phaseLength = N - 1;
    const currentPhase = Math.floor(currentRoundNum / phaseLength) + 1;
    const phaseStartRound = (currentPhase - 1) * phaseLength + 1;

    // Identify byes and matches played within the CURRENT phase (Hard Constraints)
    const currentPhaseByes = new Set();
    const currentPhaseMatchups = new Set();

    stageData.rounds.forEach((roundMatches, roundIdx) => {
        const rNum = roundIdx + 1;
        if (rNum >= phaseStartRound) {
            roundMatches.forEach(m => {
                if (m.isBye && m.player1) {
                    currentPhaseByes.add(m.player1.id);
                } else if (m.player1 && m.player2) {
                    currentPhaseMatchups.add(`${m.player1.id}-${m.player2.id}`);
                    currentPhaseMatchups.add(`${m.player2.id}-${m.player1.id}`);
                }
            });
        }
    });

    // Populate hard-constraint played bitmasks so it strictly blocks intra-phase rematches
    for (let i = 0; i < N; i++) {
        for (let j = i + 1; j < N; j++) {
            const p1 = pairingPool[i];
            const p2 = pairingPool[j];

            let alreadyPlayed = false;
            if (p1.isDummy) {
                alreadyPlayed = currentPhaseByes.has(p2.id);
            } else if (p2.isDummy) {
                alreadyPlayed = currentPhaseByes.has(p1.id);
            } else {
                alreadyPlayed = currentPhaseMatchups.has(`${p1.id}-${p2.id}`);
            }

            if (alreadyPlayed) {
                const word_j = Math.floor(j / 64);
                const bit_j = BigInt(j % 64);
                playedMatrix[i][word_j] |= (1n << bit_j);

                const word_i = Math.floor(i / 64);
                const bit_i = BigInt(i % 64);
                playedMatrix[j][word_i] |= (1n << bit_i);
            }
        }
    }

    // Compute inter-phase sliding sigmoid penalty matrix for Phase >= 2
    const sigmoidPenalties = computeSigmoidPenaltyMatrix(pairingPool, stageData.rounds, currentRoundNum + 1, N);

    // 3. Plain Greedy forward-scan handling for Byes
    if (isOdd && config.pairingAlgorithm === "plain_greedy") {
        const allByes = new Set([...stageData.playersWithByes, ...roundByeIds]);
        let byePlayer = null;
        for (let i = playersToPair.length - 1; i >= 0; i--) {
            if (!allByes.has(playersToPair[i].id)) {
                byePlayer = playersToPair[i];
                break;
            }
        }
        if (!byePlayer) byePlayer = playersToPair[playersToPair.length - 1];
        playersToPair = playersToPair.filter(p => p.id !== byePlayer.id);
    }

    // 4. Request WASM Matchmaking
    const algo = config.pairingAlgorithm || "mrv";
    const allowBacktrack = config.greedyMode !== "plain";
    const isTopK = config.blossomMode !== "standard";
    const cdclMode = config.cdclMode !== undefined ? config.cdclMode : 1;
    
    // Base params
    let maxCand = config.maxCandidates || (algo === "blossom" ? 100 : 1000);
    let timeBudgetMs = config.timeoutMs || 5000;
    let microBudget = config.microHuntBudget || 1000;

    // budget scaling based on player count and residual degree
    const shouldScale = config.scaleBudgetWithDegree === true;
    if (shouldScale) {
        const d = Math.max(1, N - (currentRoundNum + 1));
        
        const nScale = Math.max(1.0, N / 16);

        // tighter opponent bottlenecks at low degree so Worker 1 gets a bit more room
        const searchScale = Math.max(1.0, nScale * (d <= 4 ? 1.5 : 1.0));

        // high degree have quadratic clause mass O(N * d^2), so rmore time budget for CDCL
        const proverScale = Math.max(1.0, nScale * Math.min(3.0, d / 6));

        // only scale upward
        maxCand = Math.max(maxCand, Math.round(maxCand * searchScale));
        timeBudgetMs = Math.max(timeBudgetMs, Math.round(timeBudgetMs * proverScale));
        microBudget = Math.max(microBudget, Math.round(microBudget * Math.min(searchScale, 2.0)));
    }

    const matchmakerParams = {
        n: N,
        engineType: algo,
        isTopK: isTopK,
        allowBacktrack: allowBacktrack,
        checkUpToDegree: (stageData.passiveCDCL || cdclMode === 0) ? 0 : (cdclMode === 2 ? Math.ceil(N / 2) : (config.midDegreeThreshold || 6)),
        midDegreeThreshold: 0, // trickmaxxing so Worker 1's CDCL is skipped to yield candidate 1 immediately
        microHuntBudget: microBudget,
        maxCandidates: maxCand,
        currentRound: currentRoundNum + 1,
        ranks: ranks,
        playedMatrix: playedMatrix.map(row => row.map(w => w.toString())),
        timeoutMs: timeBudgetMs
    };

    await checkStorageHealth();
    let result = await requestMatchmaking(matchmakerParams);

    await checkStorageHealth();
    let result = await requestMatchmaking(matchmakerParams);
    if (result.aborted || (typeof config.isStale === 'function' && config.isStale())) {
        return stageData;
    }

    // 5. Handle Search Limit Hit / Timeout / Inconclusive
    let candidateOffset = matchmakerParams.candidateOffset || 0;
    while (result.status === 1 || result.status === 2 || result.status === 3 || result.status === 4 || result.status === 5) {
        const modalOutcome = await new Promise((resolve) => {
            openSearchFallbackModal({
                limitType: result.status === 5 ? "timeout" : (result.status === 2 ? "inconclusive" : (result.status === 3 ? "unpairable" : "candidates")),
                n: N,
                players: pairingPool,
                candidatePairs: (result.pairs && result.pairs.length > 0) ? result.pairs : [],
                playedMatrix: playedMatrix,
                currentRound: currentRoundNum + 1,
                onAcceptDoomed: (doomedPairs) => {
                    resolve({ action: 'accept', res: { status: 0, pairCount: doomedPairs.length, pairs: doomedPairs } });
                },
                onSkipCandidate: async () => {
                    candidateOffset++;
                    const nextRes = await requestMatchmaking({ ...matchmakerParams, candidateOffset });
                    resolve({ action: 'skip', res: nextRes });
                },
                onResume: async (extraBudget) => {
                    const resumeParams = {
                        ...matchmakerParams,
                        maxCandidates: maxCand + extraBudget.extraCandidates,
                        timeoutMs: timeBudgetMs + extraBudget.extraTimeoutMs,
                        candidateOffset
                    };
                    const res = await requestMatchmaking(resumeParams);
                    resolve({ action: 'resume', res });
                },
                onManualPair: (manualPairs) => {
                    resolve({ action: 'manual', res: { status: 0, pairCount: manualPairs.length, pairs: manualPairs } });
                }
            });
        });

        if (typeof config.isStale === 'function' && config.isStale()) {
            return stageData;
        }

        if (modalOutcome.action === 'accept' || modalOutcome.action === 'manual') {
            stageData.passiveCDCL = true;
            result = modalOutcome.res;
            break;
        }

        result = modalOutcome.res;
        if (result.aborted) return stageData;
        if (result.status === 0) break;
    }

    if (result.aborted || (typeof config.isStale === 'function' && config.isStale())) {
        return stageData;
    }

    // Commit completed round tracking only after pairing succeeds on a non-stale stage
    stageData.playersWithByes.push(...roundByeIds);
    stageData.pastMatchups.push(...roundMatchupKeys);
    
    // 6. Build next round's match objects
    const rawPairs = [];
    result.pairs.forEach(([uIdx, vIdx]) => {
        const p1 = pairingPool[uIdx];
        const p2 = pairingPool[vIdx];

        if (p1.isDummy || p2.isDummy) {
            const realPlayer = p1.isDummy ? p2 : p1;
            rawPairs.push({ p1: realPlayer, p2: null, isBye: true });
        } else {
            rawPairs.push({ p1: p1, p2: p2, isBye: false });
        }
    });

    // Apply color post-pass (Dutch handles colors natively (which also makes it ass-tier), all others use the post-pass)
    const finalPairs = (algo === "dutch")
        ? rawPairs.map(({ p1, p2, isBye }) => ({ player1: p1, player2: p2, isBye }))
        : optimizeMatchColors(rawPairs, stageData);

    const nextRoundMatches = finalPairs.map(({ player1, player2, isBye }) => ({
        id: crypto.randomUUID(),
        round: currentRoundNum + 1,
        player1: player1,
        player2: player2,
        score1: 0, score2: 0,
        winner: isBye ? player1 : null,
        isBye: isBye
    }));

    // Apply board ordering post-pass
    stageData.rounds.push(optimizeMatchOrder(nextRoundMatches, playersToPair));
    return stageData;
}
