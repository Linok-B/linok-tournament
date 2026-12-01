import { getIcon } from './icons.js';
import { validateDPWStageReadiness } from './dpwSetup.js';
import { saveTournamentLocally } from '../store/localData.js';
import { exportTournamentJSON } from '../store/export.js';
import { abortMatchmaking } from '../engine/matchmakers/matchmakerBridge.js';

function injectActionModalsHTML() {
    if (document.getElementById('warning-modal')) return;

    const html = `
    <!-- WARNING MODAL (HIDDEN) -->
    <div id="warning-modal" style="display: none; position: fixed; top: 0; left: 0; width: 100vw; height: 100vh; background: rgba(0,0,0,0.8); z-index: 1000; justify-content: center; align-items: center;">
        <div style="background: var(--bg-panel); padding: 30px; border-radius: 8px; max-width: 500px; border: 2px solid var(--danger); text-align: center;">
            <h2 id="warning-modal-title" style="color: var(--danger); margin-top: 0; display: flex; justify-content: center; align-items: center; gap: 10px;">
                ${getIcon('warning', 28)} DESTRUCTIVE ACTION
            </h2>
            <p id="warning-modal-text">Editing this match will permanently delete all rounds and stages that happened after it.</p>
            <p>It is highly recommended to Export a backup before continuing.</p>
            <div style="display: flex; gap: 15px; justify-content: center; margin-top: 25px;">
                <button id="modal-btn-cancel" style="background: var(--border-main); color: var(--text-main); border: none; padding: 10px 20px; border-radius: 4px; cursor: pointer;">Cancel</button>
                <button id="modal-btn-export" style="background: var(--success); color: var(--text-on-accent); border: none; padding: 10px 20px; border-radius: 4px; cursor: pointer; display:flex; align-items:center; gap:8px;">${getIcon('save', 16)} Backup Data</button>
                <button id="modal-btn-confirm" style="background: var(--danger); color: var(--text-on-accent); border: none; padding: 10px 20px; border-radius: 4px; cursor: pointer;">Delete & Edit</button>
            </div>
        </div>
    </div>

    <!-- END STAGE EARLY MODAL -->
    <div id="end-stage-modal" style="display: none; position: fixed; top: 0; left: 0; width: 100vw; height: 100vh; background: rgba(0,0,0,0.8); z-index: 1000; justify-content: center; align-items: center;">
        <div style="background: var(--bg-panel); padding: 30px; border-radius: 8px; max-width: 500px; border: 2px solid var(--accent); text-align: center;">
            <h2 style="color: var(--accent); margin-top: 0; display:flex; justify-content:center; align-items:center; gap:8px;">${getIcon('stop', 28, 'fill:currentColor;')} FORCE END STAGE</h2>
            <p>You have unfinished matches in the current round. How do you want to handle them?</p>
            
            <div style="display: flex; flex-direction: column; gap: 10px; margin-top: 25px;">
                <button id="modal-btn-end-rollback" style="background: var(--danger); color: var(--text-on-accent); padding: 10px; border-radius: 4px; border: none; cursor: pointer;">
                    <strong>Rollback Round</strong><br><small>Delete ALL matches in this current round. Only use previous rounds for standings.</small>
                </button>
                
                <button id="modal-btn-end-tie" style="background: var(--warning); color: var(--text-on-accent); padding: 10px; border-radius: 4px; border: none; cursor: pointer;">
                    <strong>Force Ties (TCG Rules)</strong><br><small>Keep submitted scores. Force all unfinished matches to be a 0-0 Tie.</small>
                </button>
                
                <button id="modal-btn-end-cancel" style="background: var(--border-main); color: var(--text-main); padding: 10px; border-radius: 4px; border: none; cursor: pointer;">
                    Cancel
                </button>
            </div>
        </div>
    </div>
    `;

    document.body.insertAdjacentHTML('beforeend', html);

    document.getElementById('warning-modal').addEventListener('click', (e) => {
        if (e.target === e.currentTarget) e.target.style.display = 'none';
    });
    document.getElementById('end-stage-modal').addEventListener('click', (e) => {
        if (e.target === e.currentTarget) e.target.style.display = 'none';
    });
}


export function initMatchController(getTournament, onUpdate) {
    injectActionModalsHTML();
    const container = document.getElementById('player-list-container');
    const standingsContainer = document.getElementById('standings-container');
    if (!container) return;

    // Master click delegator for the tournament display panel
    container.addEventListener('click', async (e) => {
        const currentTournament = getTournament();

        // 1. Handle "Submit Score" Button
        if (e.target && e.target.classList.contains('btn-report')) {
            const matchId = e.target.getAttribute('data-matchid');

            // STAGE TRANSITION GUARD (DPW Validation)
            const activeStage = currentTournament.stages[currentTournament.stages.length - 1];
            if (activeStage) {
                const currentRound = activeStage.data.rounds[activeStage.data.rounds.length - 1];
                const unfinishedMatches = currentRound.filter(m => m.winner === null && !m.isBye);
                
                // If this is the last unfinished match, submitting it MIGHT end the stage.
                if (unfinishedMatches.length === 1 && unfinishedMatches[0].id === matchId) {
                    const nextConfig = currentTournament.settings.pipeline[currentTournament.stages.length];
                    if (!validateDPWStageReadiness(nextConfig, currentTournament.players, 'report')) return;
                }
            }
            
            // Safely grab the inputs. If they don't exist in the DOM, default to '0'
            const s1Input = document.getElementById(`s1-${matchId}`);
            const s2Input = document.getElementById(`s2-${matchId}`);
            const dInput = document.getElementById(`d-${matchId}`);

            const score1 = s1Input ? s1Input.value : 0;
            const score2 = s2Input ? s2Input.value : 0;
            const draws = dInput ? dInput.value : 0;

            // Send to Engine
            const success = await currentTournament.reportMatchScore(matchId, score1, score2, draws);
            
            if (success === true) {
                await saveTournamentLocally(currentTournament);
                if (typeof onUpdate === 'function') onUpdate();
            } else if (success === false) {
                alert("Error reporting score.");
            }
        }

        // 2. Handle "Remove Player (X)" Button
        if (e.target && e.target.classList.contains('btn-remove-player')) {
            const playerId = e.target.getAttribute('data-id');
            
            if (currentTournament.removePlayer(playerId)) {
                await saveTournamentLocally(currentTournament);
                if (typeof onUpdate === 'function') onUpdate();
            }
        }

        // 3. Handle Stage Tab Clicks
        if (e.target && e.target.classList.contains('btn-stage-tab')) {
            const tabIndex = parseInt(e.target.getAttribute('data-index'));
            window.viewingStageIndex = tabIndex; // Set the global viewing index

            // Reset the camera position when switching tabs
            window.bracketCamera = { x: 0, y: 0, scale: 1 };
            
            if (typeof onUpdate === 'function') onUpdate(); // Redraw the screen
        }

        // 4. Handle Edit Match Button (Custom Modal)
        if (e.target && e.target.classList.contains('btn-edit-match')) {
            abortMatchmaking();
            const matchId = e.target.getAttribute('data-matchid');
            let result = currentTournament.undoMatch(matchId, false);

            if (result.requiresConfirmation) {
                const modal = document.getElementById('warning-modal');
                
                // Dynamically set text back to the Edit Warning
                document.getElementById('warning-modal-title').innerHTML = `${getIcon('warning', 28)} DESTRUCTIVE ACTION`;
                document.getElementById('warning-modal-text').innerText = "Editing this match will permanently delete all rounds and stages that happened after it.";
                document.getElementById('modal-btn-confirm').innerText = "Delete & Edit";
                
                modal.style.display = 'flex';

                // Define exactly what the buttons do inside the modal
                document.getElementById('modal-btn-cancel').onclick = () => {
                    modal.style.display = 'none'; // Close modal, do nothing
                };

                document.getElementById('modal-btn-export').onclick = () => {
                    exportTournamentJSON(currentTournament); // Downloads backup
                };

                document.getElementById('modal-btn-confirm').onclick = async () => {
                    // User agreed, force destructive undo
                    const finalResult = currentTournament.undoMatch(matchId, true);
                    if (finalResult.success) {
                        await saveTournamentLocally(currentTournament);
                        window.viewingStageIndex = currentTournament.stages.length - 1; 
                        if (typeof onUpdate === 'function') onUpdate();
                    }
                    modal.style.display = 'none'; // Close modal
                };

            } else if (result.success) {
                // It was a safe undo (latest round), no warning needed
                await saveTournamentLocally(currentTournament);
                window.viewingStageIndex = currentTournament.stages.length - 1; 
                if (typeof onUpdate === 'function') onUpdate();
            }
        }

        // 5. Force End Stage Early (W/ Options)
        if (e.target && e.target.id === 'btn-force-end-stage') {
            const activeStage = currentTournament.stages[currentTournament.stages.length - 1];
            if (!activeStage || !activeStage.data.rounds || activeStage.data.rounds.length === 0) return;

            // STAGE TRANSITION GUARD (DPW Validation)
            const nextConfig = currentTournament.settings.pipeline[currentTournament.stages.length];
            if (!validateDPWStageReadiness(nextConfig, currentTournament.players, 'force_end')) return;

            const currentRoundIndex = activeStage.data.rounds.length - 1;
            const currentRound = activeStage.data.rounds[currentRoundIndex];
            
            // Are there actually unfinished matches?
            const isRoundUnfinished = currentRound.some(m => m.winner === null && !m.isBye);
            const matchesSubmitted = currentRound.filter(m => m.winner !== null || m.isBye).length;
            
            // Helper function to finalize and cleanly advance view
            async function executeEndStage() {
                abortMatchmaking();
                currentTournament._mutationEpoch = (currentTournament._mutationEpoch || 0) + 1;
                currentTournament.recalculateAllStats(); 
                activeStage.status = "completed";
                activeStage.data.isComplete = true; 
                
                if (currentTournament.stages.length >= currentTournament.settings.pipeline.length) {
                    currentTournament.status = "completed";
                } else {
                    currentTournament.transitionToNextStage(currentTournament.players);
                }

                // Always snap the camera and viewing tab to the newly active stage
                window.viewingStageIndex = currentTournament.stages.length - 1;
                window.bracketCamera = { x: 0, y: 0, scale: 1 };

                await saveTournamentLocally(currentTournament);
                if (typeof onUpdate === 'function') onUpdate();
            }

            // If the round is already 100% complete, end immediately
            if (!isRoundUnfinished) {
                await executeEndStage(); 
                return;
            }

            // If not a single real match has been scored yet
            if (matchesSubmitted === 0) {
                if (activeStage.data.rounds.length <= 1) {
                    alert("Cannot end stage on Round 1 with zero matches played. To cancel this tournament, click 'Restart Tournament' instead.");
                    return;
                }
                activeStage.data.rounds.pop(); // Silent rollback of empty subsequent round
                await executeEndStage();
                return;
            }

            // Round is partial. Show the Modal
            const modal = document.getElementById('end-stage-modal');
            modal.style.display = 'flex';

            document.getElementById('modal-btn-end-rollback').onclick = async () => {
                // Cannot rollback Round 1 (no previous rounds exist to determine standings)
                if (activeStage.data.rounds.length <= 1) {
                    alert("Cannot rollback Round 1 because there are no previous rounds to determine standings. Choose 'Force Ties' or click 'Restart Tournament' in the sidebar.");
                    return;
                }
                modal.style.display = 'none';
                activeStage.data.rounds.pop(); 
                await executeEndStage();
            };

            document.getElementById('modal-btn-end-tie').onclick = async () => {
                if (activeStage.config.type === "single_elimination" || activeStage.config.type === "double_elimination") {
                    alert("You cannot force ties in an Elimination bracket. Please Rollback instead.");
                    return;
                }
                modal.style.display = 'none';
                currentRound.forEach(m => {
                    if (m.winner === null && !m.isBye) {
                        m.score1 = 0; m.score2 = 0; m.draws = 0; m.winner = "tie";
                    }
                });
                await executeEndStage();
            };

            document.getElementById('modal-btn-end-cancel').onclick = () => {
                modal.style.display = 'none';
            };
        }

        // Handle rename player button
        if (e.target && e.target.closest('.btn-rename-player')) {
            const btn = e.target.closest('.btn-rename-player');
            const playerId = btn.getAttribute('data-id');
            const player = currentTournament.players.find(p => p.id === playerId);
            if (!player) return;

            const newName = prompt("Rename player:", player.name);
            if (newName && newName.trim() && newName.trim() !== player.name) {
                currentTournament.renamePlayer(playerId, newName.trim());
                await saveTournamentLocally(currentTournament);
                if (typeof onUpdate === 'function') onUpdate();
            }
        }
        
    });

    // Handle Custom Drag-and-Drop List Reordering
    document.addEventListener('playerListReordered', async (e) => {
        const currentTournament = getTournament();
        if (currentTournament.status !== "setup") return;

        const newOrderIds = e.detail.newOrderIds;
        
        // 1. Update the Engine
        const reorderedPlayers = newOrderIds.map(id => {
            return currentTournament.players.find(p => p.id === id);
        }).filter(Boolean); 
        currentTournament.players = reorderedPlayers;
        
        currentTournament.players.forEach((p, index) => {
            p.seed = index + 1;
            p.originalSeed = index + 1;
        });
        
        // 2. Target the correct sub-list
        const listContainer = document.getElementById('players-list');
        if (listContainer) {
            Array.from(listContainer.children).forEach((card, index) => {
                const seedSpan = card.querySelector('.seed-number');
                if (seedSpan) {
                    seedSpan.innerText = `${index + 1}`;
                }
            });
        }
        
        await saveTournamentLocally(currentTournament);
    });

    // Standings leaderboard listener for rename player and layout toggle clicks
    if (standingsContainer) {
        standingsContainer.addEventListener('click', async (e) => {
            const toggleBtn = e.target && e.target.closest('.btn-toggle-lb-layout');
            if (toggleBtn) {
                const currentTournament = getTournament();
                if (!currentTournament.settings.ui) currentTournament.settings.ui = {};
                currentTournament.settings.ui.leaderboardSide = !currentTournament.settings.ui.leaderboardSide;
                await saveTournamentLocally(currentTournament);
                if (typeof onUpdate === 'function') onUpdate();
                return;
            }

            const swapBtn = e.target && e.target.closest('.btn-swap-lb-side');
            if (swapBtn) {
                const currentTournament = getTournament();
                if (!currentTournament.settings.ui) currentTournament.settings.ui = {};
                currentTournament.settings.ui.leaderboardInverted = !currentTournament.settings.ui.leaderboardInverted;
                await saveTournamentLocally(currentTournament);
                if (typeof onUpdate === 'function') onUpdate();
                return;
            }

            const btn = e.target && e.target.closest('.btn-rename-player');
            if (!btn) return;

            const currentTournament = getTournament();
            const playerId = btn.getAttribute('data-id');
            const player = currentTournament.players.find(p => p.id === playerId);
            if (!player) return;

            const newName = prompt("Rename player:", player.name);
            if (newName && newName.trim() && newName.trim() !== player.name) {
                currentTournament.renamePlayer(playerId, newName.trim());
                await saveTournamentLocally(currentTournament);
                if (typeof onUpdate === 'function') onUpdate();
            }
        });
    }

    // Workspace Splitter Drag-to-Resize
    const splitter = document.getElementById('workspace-splitter');
    const panels = document.getElementById('workspace-panels');
    if (splitter && panels && standingsContainer) {
        let isDraggingSplit = false;
        let grabOffset = 0;
        const MIN_LB_PX = 160;
        const MIN_BRACKET_PX = 200;

        const stopSplitDrag = async (save) => {
            if (!isDraggingSplit) return;
            isDraggingSplit = false;
            grabOffset = 0;
            document.body.classList.remove('is-resizing-split');

            if (save) {
                const currentTournament = getTournament();
                if (currentTournament) {
                    await saveTournamentLocally(currentTournament);
                }
            }
        };

        splitter.addEventListener('mousedown', (e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            const splitterRect = splitter.getBoundingClientRect();
            grabOffset = e.clientX - (splitterRect.left + splitterRect.width / 2);
            isDraggingSplit = true;
            document.body.classList.add('is-resizing-split');
        });

        window.addEventListener('mousemove', (e) => {
            if (!isDraggingSplit) return;

            const currentTournament = getTournament();
            if (!currentTournament?.settings?.ui?.leaderboardSide) return;

            const panelsRect = panels.getBoundingClientRect();
            const pStyle = getComputedStyle(panels);
            const contentLeft = panelsRect.left + (parseFloat(pStyle.paddingLeft) || 0);
            const contentRight = panelsRect.right - (parseFloat(pStyle.paddingRight) || 0);
            const contentWidth = contentRight - contentLeft;

            const splitterW = splitter.offsetWidth || 14;
            const targetCenter = e.clientX - grabOffset;
            const isInverted = !!currentTournament.settings.ui.leaderboardInverted;

            // Normal: Bracket Left, Leaderboard Right | Inverted: Leaderboard Left, Bracket Right
            const rawWidth = isInverted
                ? (targetCenter - contentLeft - splitterW / 2)
                : (contentRight - targetCenter - splitterW / 2);

            const maxAllowed = Math.max(MIN_LB_PX, contentWidth - MIN_BRACKET_PX - splitterW);
            const clampedWidth = Math.round(Math.max(MIN_LB_PX, Math.min(maxAllowed, rawWidth)));

            standingsContainer.style.width = `${clampedWidth}px`;
            standingsContainer.style.maxWidth = 'calc(100% - 220px)';
            currentTournament.settings.ui.leaderboardSplitWidth = clampedWidth;
        });

        window.addEventListener('mouseup', () => stopSplitDrag(true));
        window.addEventListener('blur', () => stopSplitDrag(true));

        splitter.addEventListener('dblclick', async () => {
            const currentTournament = getTournament();
            if (currentTournament?.settings?.ui) {
                delete currentTournament.settings.ui.leaderboardSplitWidth;
                standingsContainer.style.width = '';
                standingsContainer.style.maxWidth = '';
                await saveTournamentLocally(currentTournament);
            }
        });
    }
}
