import { getFormat } from './formats/registry.js';
import { calculateTiebreakers } from './systems/tiebreakers.js';

export class Tournament {

    constructor() {
        this.players = [];
        this.stages = [];
        this.status = "setup"; 
        this._mutationEpoch = 0;
        
        this.settings = { 
            name: "Untitled Tournament",
            pointsForWin: 3,
            pointsForDraw: 1,
            pointsForLoss: 0,
            
            pointsForGameWin: 3,
            pointsForGameDraw: 1,
            pointsForGameLoss: 0,
            recordFormat: "wld",

            randomizeSeeds: false,
            playThirdPlaceMatch: false,
            showFullBracket: false,
            hideByes: false,

            // Default waterfal (Host can change this later)
            tiebreakers: ["game_differential", "head_to_head", "buchholz", "seed"], 

            
            // Default to just Single Elim
            pipeline: [
                { type: "single_elimination", tiebreakers: ["placement", "seed"] } //so dunno how it worked before but it broke at some point so adding this here to fix the issue of the default stage not having tiebreakers
            ],

            // UI STATE
            ui: {
                theme: "modern",
                layout: "modern",
                leaderboardSide: false,
                leaderboardInverted: false,
                customColors: {
                    bgDark: "#1e1e2e",
                    bgPanel: "#2a2a3e",
                    bgBracket: "#11111b",
                    accent: "#89b4fa",
                    success: "#a6e3a1",
                    danger: "#f38ba8"
                }
            }
        };
    }

    addPlayer(name, startingElo) {
        if (this.status !== "setup") return null; 
        
        const newPlayer = { 
            id: crypto.randomUUID(), 
            name: name, 
            elo: parseInt(startingElo) || 1200, 
            seed: this.players.length + 1, 
            originalSeed: this.players.length + 1,
            
            // FUTURE PROOFING: A place to inject JSON team data, unit weights, or custom flags later
            metadata: {
                teamScore: 0,
                units: [] 
            },

            stats: {
                matchWins: 0, matchLosses: 0, matchDraws: 0,
                gameWins: 0, gameLosses: 0,
                points: 0      
            }
        };
        this.players.push(newPlayer);
        return newPlayer;
    }

    removePlayer(playerId) {
        if (this.status !== "setup") return false; // Can only remove during setup
        this.players = this.players.filter(p => p.id !== playerId);
        
        // Re-adjust seeds so they stay sequential (1, 2, 3...)
        this.players.forEach((p, index) => p.seed = index + 1);
        return true;
    }

    startTournament() {
        if (this.players.length < 2 || this.settings.pipeline.length === 0) return false;
        
        // Execute Randomize Seeds
        if (this.settings.randomizeSeeds) {
            // Fisher-Yates Shuffle Algorithm
            for (let i = this.players.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [this.players[i], this.players[j]] = [this.players[j], this.players[i]];
            }
            
            // Re-assign the official seed numbers based on the new random physical order
            this.players.forEach((p, index) => {
                p.seed = index + 1;
            });
        }
        
        this._mutationEpoch = (this._mutationEpoch || 0) + 1;
        this.status = "active";
        this.transitionToNextStage(this.players);
        return true;
    }

    transitionToNextStage(incomingPlayers) {
        const nextStageIndex = this.stages.length;
        const config = this.settings.pipeline[nextStageIndex];

        if (!config) {
            this.status = "completed";
            return;
        }

        let playersForNextStage = [...incomingPlayers];

        // RULE: Only revive if a Top Cut is explicitly defined
        if (config.cutToTop !== undefined && config.cutToTop !== null && config.cutToTop > 0) {
            
            let pastStageTiebreakers = this.settings.tiebreakers;
            if (this.stages.length > 0 && this.stages[this.stages.length - 1].config.tiebreakers) {
                pastStageTiebreakers = this.stages[this.stages.length - 1].config.tiebreakers;
            }

            // Sort EVERYONE by standings (including the dead)
            const sortFunction = calculateTiebreakers(this.players, this.stages);
            playersForNextStage.sort((a, b) => sortFunction(a, b, pastStageTiebreakers));
            
            // Slice the Top N (if N > length, slice returns everyone)
            playersForNextStage = playersForNextStage.slice(0, config.cutToTop);
            
            // REVIVE: These players made the cut, so they are alive for the next stage
            playersForNextStage.forEach((p, index) => { 
                p.isEliminated = false;
                p.seed = index + 1; 
            });
            
        } else {
            // No Top Cut? Only people who survived the previous stage (un-eliminated) move on
            playersForNextStage = playersForNextStage.filter(p => !p.isEliminated);
            
            // Re-seed survivors
            playersForNextStage.forEach((p, index) => { p.seed = index + 1; });
        }

        this.executeTransition(playersForNextStage, config, nextStageIndex);
    }

    executeTransition(playersForNextStage, config, nextStageIndex) {

        if (config.type === "swiss" || config.type === "dpw_swiss") {
            import('./matchmakers/matchmakerBridge.js').then(({ preloadEngine }) => {
                preloadEngine(config.pairingAlgorithm || "mrv");
            });
        }
        
        const formatEngine = getFormat(config.type);

        // DYNAMIC DPW MATH CALCULATION
        if (config.type === "dpw_swiss") {
            let sumDiff = 0, pairs = 0;
            for(let i=0; i<playersForNextStage.length; i++) {
                for(let j=i+1; j<playersForNextStage.length; j++) {
                    const ts1 = playersForNextStage[i].metadata?.dpwTS || 0;
                    const ts2 = playersForNextStage[j].metadata?.dpwTS || 0;
                    sumDiff += Math.abs(ts1 - ts2);
                    pairs++;
                }
            }
            const avgDiff = pairs > 0 ? (sumDiff / pairs) : 0;
            const C_TS = Math.max((config.ts_multiplier || 4) * avgDiff, 1);

            const totalRounds = config.maxRounds || Math.max(1, Math.ceil(Math.log2(playersForNextStage.length)));
            const r_ramp = Math.max(1, Math.floor(totalRounds / 3));
            const K_base = (config.target_spread || 200) / totalRounds;

            // Freeze the math for this specific stage execution!
            config.computedMath = { C_TS, K_base, r_ramp, totalRounds };
        }

        const stageData = formatEngine.initStage(playersForNextStage, config);

        this.stages.push({
            id: crypto.randomUUID(),
            stageNumber: nextStageIndex + 1,
            config: config,
            data: stageData,
            status: "active"
        });

        this.recalculateAllStats();

        import('../store/localData.js').then(({ saveTournamentLocally }) => {
            saveTournamentLocally(this);
            document.getElementById('btn-add-player').dispatchEvent(new Event('stateChanged'));
        });
    }

    async reportMatchScore(matchId, score1, score2, draws = 0) {
        if (this.status !== "active") return false;
    
        const activeStage = this.stages[this.stages.length - 1];
        const currentRound = activeStage.data.rounds[activeStage.data.rounds.length - 1];
        const match = currentRound.find(m => m.id === matchId);
        if (!match || match.winner) return false;
    
        match.score1 = parseInt(score1) || 0;
        match.score2 = parseInt(score2) || 0;
        match.draws = parseInt(draws) || 0;
    
        if ((activeStage.config.type === "single_elimination" || activeStage.config.type === "double_elimination") && match.score1 === match.score2) {
            alert("Ties are not allowed in Elimination formats!");
            return false; 
        }
    
        if (match.score1 > match.score2) match.winner = match.player1;
        else if (match.score2 > match.score1) match.winner = match.player2;
        else match.winner = "tie"; 
    
        this.recalculateAllStats();
    
        const isRoundComplete = currentRound.every(m => m.winner !== null);
        
        if (isRoundComplete) {
            const formatEngine = getFormat(activeStage.config.type);
            const epochAtStart = this._mutationEpoch || 0;
            const stageIdAtStart = activeStage.id;
            
            const combinedConfig = { 
                ...this.settings, 
                ...activeStage.config,
                isStale: () => (
                    (this._mutationEpoch || 0) !== epochAtStart ||
                    this.status !== "active" ||
                    activeStage.status !== "active" ||
                    this.stages[this.stages.length - 1]?.id !== stageIdAtStart
                )
            };
    
            // Await async format engine advance
            const nextStageData = await formatEngine.advanceStage(activeStage.data, combinedConfig, this.players);

            if (combinedConfig.isStale()) {
                return 'aborted';
            }

            activeStage.data = nextStageData;
            this.recalculateAllStats();
    
            if (activeStage.data.isComplete) {
                activeStage.status = "completed";
                if (this.stages.length >= this.settings.pipeline.length) {
                    this.status = "completed";
                } else {
                    this.transitionToNextStage(this.players);
                }
            }
        }
        
        return true; 
    }

    
    recalculateAllStats() {
        // Reset everyone to zero AND revive everyone
        this.players.forEach(p => {
            p.isEliminated = false; 
            p.stats = { matchWins: 0, matchLosses: 0, matchDraws: 0, gameWins: 0, gameLosses: 0, gameDraws: 0, points: 0, gamePoints: 0, dpwRating: 1000, eliminationScore: 9999, maxStageReached: -1 };
        });

        const ptsForWin = this.settings.pointsForWin !== undefined ? this.settings.pointsForWin : 3;
        const ptsForDraw = this.settings.pointsForDraw !== undefined ? this.settings.pointsForDraw : 1;
        const ptsForLoss = this.settings.pointsForLoss !== undefined ? this.settings.pointsForLoss : 0;

        // Tally up every completed match
        this.stages.forEach(stage => {
            // CHRONOLOGICAL RATING RESET
            if (stage.config.type === "dpw_swiss" && stage.config.resetRatings !== false) {
                this.players.forEach(p => p.stats.dpwRating = 1000);
            }

            // MISSED THE CUT ROUND 0 FAILSAFE
            if (stage.config.type === "single_elimination" || stage.config.type === "double_elimination") {
                const activePlayerIds = new Set();
                stage.data.rounds.forEach(round => {
                    round.forEach(match => {
                        if (match.player1 && !match.player1.isPhantom) activePlayerIds.add(match.player1.id);
                        if (match.player2 && !match.player2.isPhantom) activePlayerIds.add(match.player2.id);
                    });
                });

                this.players.forEach(p => {
                    // If they are not in the active bracket and haven't already died in a previous stage
                    if (!activePlayerIds.has(p.id) && p.stats.eliminationScore === 9999) {
                        p.stats.eliminationScore = 0; // Cut at Round 0
                        p.isEliminated = true;
                    }
                });
            }

            stage.data.rounds.forEach(round => {
                round.forEach(match => {

                    const p1 = this.players.find(p => p.id === match.player1?.id);
                    const p2 = this.players.find(p => p.id === match.player2?.id);

                    // PRE-CALCULATE DPW DELTAS FOR UI
                    if (stage.config.type === "dpw_swiss" && p1 && p2 && !match.isBye) {
                        const p1TS = p1.metadata?.dpwTS ?? 0;
                        const p2TS = p2.metadata?.dpwTS ?? 0;
                        
                        const math = stage.config.computedMath || {};
                        const C_TS = math.C_TS ?? 1;  
                        const K_base = math.K_base ?? 20; 
                        const r_ramp = math.r_ramp ?? 1;
                        
                        const C_R = 400;
                        const beta = stage.config.beta ?? 0.7;
                        const K_r = K_base * Math.min(1, match.round / r_ramp);  
                        
                        const D = beta * ((p1TS - p2TS) / C_TS) + (1 - beta) * ((p1.stats.dpwRating - p2.stats.dpwRating) / C_R);
                        const E_A = 1 / (1 + Math.pow(10, -D));

                        const getDelta = (S) => {
                            const raw = K_r * (S - E_A);
                            const mag = Math.abs(raw) >= 0.5 ? Math.max(1, Math.round(Math.abs(raw))) : 0;
                            return { raw, mag };
                        };

                        const winStats = getDelta(1);
                        const lossStats = getDelta(0);
                        const tieStats = getDelta(0.5);

                        match.dpwDeltas = {
                            p1Win: winStats.mag, 
                            p2Win: lossStats.mag, 
                            tieRaw: tieStats.raw, 
                            tieMag: tieStats.mag
                        };
                    }

                    if (!match.winner) return;

                    if (match.isBye && p1) {
                        p1.stats.matchWins++; p1.stats.points += ptsForWin;
                        return; // Byes don't affect rating, only standings points
                    }

                    if (p1 && p2) {
                        p1.stats.gameWins += match.score1; p1.stats.gameLosses += match.score2;
                        p2.stats.gameWins += match.score2; p2.stats.gameLosses += match.score1;

                        p1.stats.gameDraws += (match.draws || 0);
                        p2.stats.gameDraws += (match.draws || 0);

                        let loserObj = null;

                        if (match.winner.id === p1.id) {
                            p1.stats.matchWins++; p1.stats.points += ptsForWin; 
                            p2.stats.matchLosses++; p2.stats.points += ptsForLoss;
                            loserObj = p2;
                        } else if (match.winner.id === p2.id) {
                            p2.stats.matchWins++; p2.stats.points += ptsForWin; 
                            p1.stats.matchLosses++; p1.stats.points += ptsForLoss;
                            loserObj = p1;
                        } else if (match.winner === "tie") {
                            p1.stats.matchDraws++; p2.stats.matchDraws++;
                            p1.stats.points += ptsForDraw; p2.stats.points += ptsForDraw;
                        }

                        // APPLY DPW RATING
                        if (stage.config.type === "dpw_swiss" && match.dpwDeltas) {
                            let actualRaw = 0;
                            let actualMag = 0;

                            if (match.winner === "tie") {
                                actualRaw = match.dpwDeltas.tieRaw;
                                actualMag = match.dpwDeltas.tieMag;
                            } else if (match.winner.id === p1.id) {
                                actualRaw = 1; // P1 won
                                actualMag = match.dpwDeltas.p1Win;
                            } else {
                                actualRaw = -1; // P2 won
                                actualMag = match.dpwDeltas.p2Win;
                            }

                            if (actualMag > 0) {
                                if (actualRaw > 0) {
                                    p1.stats.dpwRating += actualMag;
                                    p2.stats.dpwRating -= actualMag;
                                } else if (actualRaw < 0) {
                                    p1.stats.dpwRating -= actualMag;
                                    p2.stats.dpwRating += actualMag;
                                }
                            }
                        }

                        // Iron-clad Elimination check
                        // FGC PLACEMENT & ELIMINATION CHECK
                        if (loserObj) {
                            let isTrueElimination = false;

                            if (stage.config.type === "single_elimination") {
                                if (!match.isThirdPlaceMatch) isTrueElimination = true;
                            } else if (stage.config.type === "double_elimination") {
                                if (match.bracket === "losers") isTrueElimination = true;
                                if (match.bracket === "grand_finals") {
                                    // In GF1, if the Winners Champ loses, they just drop to GF2. Not eliminated yet
                                    if (!match.bracketReset && loserObj.id === match.player1?.id) {
                                        isTrueElimination = false;
                                    } else {
                                        isTrueElimination = true;
                                    }
                                }
                            }

                            if (isTrueElimination) {
                                loserObj.isEliminated = true;
                                loserObj.stats.eliminationScore = match.round;
                            }

                            // Explicit placement logic for 3rd Place Match
                            // (Loser gets Round - 0.9, Winner gets Round - 0.5, perfectly putting them between Semis and GF)
                            if (stage.config.type === "single_elimination" && match.isThirdPlaceMatch) {
                                loserObj.stats.eliminationScore = match.round - 0.9; 
                                match.winner.stats.eliminationScore = match.round - 0.5;
                            }
                        }
                    }
                });
            });

            // freeze leaderboard stats at end of stage (surely I havent forgotten about any... surely....)
            stage.data.frozenStats = this.players.map(p => ({
                id: p.id,
                stats: {
                    matchWins: p.stats.matchWins,
                    matchLosses: p.stats.matchLosses,
                    matchDraws: p.stats.matchDraws,
                    gameWins: p.stats.gameWins,
                    gameLosses: p.stats.gameLosses,
                    gameDraws: p.stats.gameDraws,
                    points: p.stats.points,
                    gamePoints: p.stats.gamePoints,
                    dpwRating: p.stats.dpwRating,
                    eliminationScore: p.stats.eliminationScore,
                    maxStageReached: p.stats.maxStageReached
                }
            }));
        });

        // calculate game points dynamically
        const gWin = this.settings.pointsForGameWin !== undefined ? this.settings.pointsForGameWin : 3;
        const gDraw = this.settings.pointsForGameDraw !== undefined ? this.settings.pointsForGameDraw : 1;
        const gLoss = this.settings.pointsForGameLoss !== undefined ? this.settings.pointsForGameLoss : 0;

        this.players.forEach(p => {
            p.stats.gamePoints = (p.stats.gameWins * gWin) + (p.stats.gameDraws * gDraw) + (p.stats.gameLosses * gLoss);
        });
    }

    // Undo/Edit Match
    undoMatch(matchId, forceDestructive = false) {
        let foundStageIndex = -1;
        let foundRoundIndex = -1;
        let targetMatch = null;

        // Find exactly where this match lives
        for (let s = 0; s < this.stages.length; s++) {
            for (let r = 0; r < this.stages[s].data.rounds.length; r++) {
                const m = this.stages[s].data.rounds[r].find(x => x.id === matchId);
                if (m) {
                    foundStageIndex = s; foundRoundIndex = r; targetMatch = m;
                    break;
                }
            }
        }

        if (!targetMatch || !targetMatch.winner) return { success: false, reason: "Match not found or already active." };

        const stage = this.stages[foundStageIndex];
        const isLatestRound = (foundRoundIndex === stage.data.rounds.length - 1) && (foundStageIndex === this.stages.length - 1);

        // If it's an old round and we haven't confirmed destruction, abort and warn the UI
        if (!isLatestRound && !forceDestructive) {
            return { success: false, requiresConfirmation: true };
        }

        // DESTRUCTIVE ACTION: Delete all stages that came AFTER this stage
        this.stages = this.stages.slice(0, foundStageIndex + 1);
        
        // DESTRUCTIVE ACTION: Delete all rounds that came AFTER this round
        stage.data.rounds = stage.data.rounds.slice(0, foundRoundIndex + 1);

        // Reset the match
        targetMatch.winner = null;
        this._mutationEpoch = (this._mutationEpoch || 0) + 1;
        // targetMatch.score1 = 0; // Commented out just in case
        // targetMatch.score2 = 0; // Commented out just in case

        // Reactivate the tournament
        stage.status = "active";
        stage.data.isComplete = false;
        this.status = "active";

        this.recalculateAllStats();
        return { success: true };
    }

    renamePlayer(playerId, newName) {
        const player = this.players.find(p => p.id === playerId);
        if (!player || !newName || !newName.trim()) return false;

        player.name = newName.trim();

        // Synchronize name across all past, present, and future matches in all stages. Note to self: mayhaps consider getting settings so ts may instead happen only per stare or smth
        this.stages.forEach(stage => {
            stage.data.rounds?.forEach(round => {
                round.forEach(match => {
                    if (match.player1 && match.player1.id === playerId) {
                        match.player1.name = player.name;
                    }
                    if (match.player2 && match.player2.id === playerId) {
                        match.player2.name = player.name;
                    }
                    if (match.winner && match.winner.id === playerId) {
                        match.winner.name = player.name;
                    }
                });
            });
        });

        return true;
    }
}
