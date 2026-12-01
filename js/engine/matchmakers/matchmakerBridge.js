import { startLoading, stopLoading } from '../../ui/spinner.js';

/*
lore:
by forcing `midDegreeThreshold: 0` from here, Worker 1 is
forced into running only the quick SAT huntm, and if inconclusive, it yields the candidate
immediately with status 6 instead of blocking in its internal synch CDCL.
Candidate verification runs the CDCL Prover and the Full SAT
Hunter concurrently in separate WebWorkers. First conclusive status wins, as originally intended.
Terminating a hung CDCL worker, due to browserslop, requires its termination, so to prevent
paying the re-compilation latency, a warm hot-spare CDCL worker is kept on standby.
If the candidate is found near the end of the search budget,
verification gets its own independent grace window so candidates are never dropped mid-check.
Note to myself: These JS orchestration tricks should eventually be replaced by native behavior of the cpp logic.
*/

let worker1 = null;
let cdclActive = null;
let cdclSpare = null;
let satHunter = null;

let isW1Busy = false;
let isCDCLBusy = false;
let isSATBusy = false;
let activeAbort = null;

let currentRequestId = 0;
let proverRequestId = 0;

const pendingRequests = new Map();
const pendingProverCallbacks = new Map();

function killWorker(w) {
    if (w) {
        try { w.terminate(); } catch (e) {}
    }
}

function createMatchmakerWorker() {
    const w = new Worker('./js/engine/matchmakers/matchmakerWorker.js');
    w.onmessage = (e) => {
        isW1Busy = false;
        const { id, success, status, pairCount, pairs, error } = e.data;
        const handler = pendingRequests.get(id);
        if (handler) {
            if (!success) handler.reject(new Error(error));
            else handler.onMessage({ status, pairCount, pairs });
        }
    };
    return w;
}

function createProverWorker() {
    const w = new Worker('./js/engine/matchmakers/satProverWorker.js');
    w.onmessage = (e) => {
        const { id, success, status, error } = e.data;
        const cb = pendingProverCallbacks.get(id);
        if (cb) {
            pendingProverCallbacks.delete(id);
            if (!success) cb.reject(new Error(error));
            else cb.resolve(status);
        }
    };
    return w;
}

function getWorker1() {
    if (!worker1) worker1 = createMatchmakerWorker();
    return worker1;
}

function getCDCLActive() {
    if (!cdclActive) cdclActive = createProverWorker();
    return cdclActive;
}

function getCDCLSpare() {
    if (!cdclSpare) {
        cdclSpare = createProverWorker();
        cdclSpare.postMessage({ type: 'PRELOAD' });
    }
    return cdclSpare;
}

function getSATHunter() {
    if (!satHunter) satHunter = createProverWorker();
    return satHunter;
}

function reWarmSpareCDCL() {
    killWorker(cdclSpare);
    cdclSpare = createProverWorker();
    cdclSpare.postMessage({ type: 'PRELOAD' });
}

function reWarmSATHunter() {
    killWorker(satHunter);
    satHunter = createProverWorker();
    satHunter.postMessage({ type: 'PRELOAD' });
}

function promoteSpareCDCL() {
    killWorker(cdclActive);
    cdclActive = cdclSpare || createProverWorker();
    cdclSpare = null;
    reWarmSpareCDCL();
}

function reWarmWorker1(engineType = 'blossom') {
    killWorker(worker1);
    worker1 = createMatchmakerWorker();
    worker1.postMessage({ type: 'PRELOAD', engineType });
    isW1Busy = false;
}

export function abortMatchmaking(nextEngineType) {
    if (activeAbort) {
        const fn = activeAbort;
        activeAbort = null;
        fn(nextEngineType);
    }
}

export async function requestMatchmaking(params) {
    // Preempt any older in-flight matchmaking request so globals and/or workers never collide
    abortMatchmaking(params.engineType);

    startLoading("Computing Swiss Pairings...", 250);

    const reqId = ++currentRequestId;
    const w1 = getWorker1();
    getCDCLActive();
    getCDCLSpare();
    getSATHunter();

    return new Promise((resolve) => {
        let isDone = false;
        let candidateOffset = params.candidateOffset || 0;
        let firstCandidate = null;
        let bestInconclusiveCandidate = null;
        
        let searchTimer = null;
        let verifyTimer = null;

        const cleanupTimers = () => {
            if (searchTimer) clearTimeout(searchTimer);
            if (verifyTimer) clearTimeout(verifyTimer);
            searchTimer = null;
            verifyTimer = null;
        };

        const cancelBusyProvers = () => {
            if (isCDCLBusy) {
                promoteSpareCDCL();
                isCDCLBusy = false;
            }
            if (isSATBusy) {
                reWarmSATHunter();
                isSATBusy = false;
            }
        };

        const finish = (result) => {
            if (isDone) return;
            isDone = true;
            if (activeAbort === abortSelf) activeAbort = null;
            cleanupTimers();
            cancelBusyProvers();
            pendingRequests.delete(reqId);
            stopLoading();
            resolve(result);
        };

        const abortSelf = (nextEngineType) => {
            if (isDone) return;
            pendingProverCallbacks.clear();
            if (isW1Busy) {
                reWarmWorker1(nextEngineType || params.engineType);
            }
            finish({ status: -1, aborted: true, pairCount: 0, pairs: [] });
        };

        activeAbort = abortSelf;

        // Watchdoggo
        const searchTimeoutMs = (params.timeoutMs || 5000);
        searchTimer = setTimeout(() => {
            if (isDone) return;
            if (!firstCandidate && !bestInconclusiveCandidate) {
                // Completely timed out with zero candidates found
                reWarmWorker1(params.engineType);
                finish({ status: 5, pairCount: 0, pairs: [] });
            }
            // If candidates exist, let verification grace window conclude naturally
        }, searchTimeoutMs + 1000);

        // Runs parallel verification race on candidate k
        const verifyCandidateParallel = async (candidatePairs) => {
            const d = params.n - params.currentRound;
            const cdclId = ++proverRequestId;
            const satId = ++proverRequestId;

            let cdclSettled = false;
            let satSettled = false;
            let cdclResult = 2; // Default inconclusive
            let satResult = 2;
            let resolved = false;

            return new Promise((vResolve) => {
                const settleVerification = (verdict) => {
                    if (resolved) return;
                    resolved = true;
                    if (verifyTimer) {
                        clearTimeout(verifyTimer);
                        verifyTimer = null;
                    }
                    pendingProverCallbacks.delete(cdclId);
                    pendingProverCallbacks.delete(satId);
                    cancelBusyProvers();
                    vResolve(verdict);
                };

                const checkVerdict = () => {
                    if (isDone || resolved) return;
                    // Immediate SAT confirmed by EITHER worker
                    if (cdclResult === 0 || satResult === 0) {
                        settleVerification(0);
                        return;
                    }
                    // CDCL confirmed UNSAT -> Candidate is dead
                    if (cdclResult === 1) {
                        settleVerification(1);
                        return;
                    }
                    // oth finished and are inconclusive
                    if (cdclSettled && satSettled) {
                        settleVerification(2);
                    }
                };

                // Start dedicated candidate verification grace timer
                if (verifyTimer) clearTimeout(verifyTimer);
                verifyTimer = setTimeout(() => {
                    if (isDone || resolved) return;
                    if (!cdclSettled) {
                        // CDCL timed out: kill active and hot-swap spare. Leave SAT Hunter hunting if still hunting
                        promoteSpareCDCL();
                        isCDCLBusy = false;
                        pendingProverCallbacks.delete(cdclId);
                        cdclSettled = true;
                        cdclResult = 2;
                    }
                    if (!satSettled && searchTimeoutMs > 0) {
                        // Give SAT Hunter up to one final 1000ms grace tick if still hunting, otherwise settle
                        setTimeout(() => {
                            if (isDone || resolved || satSettled) return;
                            reWarmSATHunter();
                            isSATBusy = false;
                            pendingProverCallbacks.delete(satId);
                            satSettled = true;
                            satResult = 2;
                            checkVerdict();
                        }, 1000);
                    }
                    checkVerdict();
                }, 1500);

                // Start CDCL Prover
                pendingProverCallbacks.set(cdclId, {
                    resolve: (status) => {
                        isCDCLBusy = false;
                        cdclSettled = true;
                        cdclResult = status;
                        checkVerdict();
                    },
                    reject: () => {
                        // Crashed/pathological candidate in CDCL: swap spare, mark inconclusive
                        promoteSpareCDCL();
                        isCDCLBusy = false;
                        cdclSettled = true;
                        cdclResult = 2;
                        checkVerdict();
                    }
                });

                isCDCLBusy = true;
                cdclActive.postMessage({
                    id: cdclId,
                    type: 'CDCL_PROVE',
                    n: params.n,
                    d: d,
                    playedMatrix: params.playedMatrix,
                    pairs: candidatePairs,
                    maxConflicts: 50000
                });

                // Start SAT Hunter
                pendingProverCallbacks.set(satId, {
                    resolve: (status) => {
                        isSATBusy = false;
                        satSettled = true;
                        satResult = status;
                        checkVerdict();
                    },
                    reject: () => {
                        reWarmSATHunter();
                        isSATBusy = false;
                        satSettled = true;
                        satResult = 2;
                        checkVerdict();
                    }
                });

                isSATBusy = true;
                satHunter.postMessage({
                    id: satId,
                    type: 'SAT_HUNT',
                    n: params.n,
                    d: d,
                    playedMatrix: params.playedMatrix,
                    pairs: candidatePairs,
                    maxFlips: 30000
                });
            });
        };

        const handleWorker1Response = async (res) => {
            if (isDone) return;
            try {
                // Status 6: Worker 1 yielded the candidate for verification
                if (res.status === 6) {
                    if (!firstCandidate) firstCandidate = res.pairs;

                    const verdict = await verifyCandidateParallel(res.pairs);
                    if (isDone) return;

                    if (verdict === 0) {
                        // SAT Confirmed
                        finish({ status: 0, pairCount: res.pairs.length, pairs: res.pairs });
                        return;
                    }

                    if (verdict === 1) {
                        // CDCL proved UNSAT
                        candidateOffset++;
                        isW1Busy = true;
                        w1.postMessage({ id: reqId, ...params, candidateOffset });
                        return;
                    }

                    // 2 is inconclusive
                    if (!bestInconclusiveCandidate) bestInconclusiveCandidate = res.pairs;
                    candidateOffset++;

                    if (candidateOffset >= (params.maxCandidates || 100)) {
                        finish({ status: 2, pairCount: bestInconclusiveCandidate.length, pairs: bestInconclusiveCandidate });
                        return;
                    }

                    isW1Busy = true;
                    w1.postMessage({ id: reqId, ...params, candidateOffset });
                    return;
                }

                // worker 1 already proved sat by luckl
                if (res.status === 0) {
                    finish(res);
                    return;
                }

                // Status 4 or 3 or 5
                if (bestInconclusiveCandidate || firstCandidate) {
                    const fallbackPairs = bestInconclusiveCandidate || firstCandidate;
                    finish({ status: 2, pairCount: fallbackPairs.length, pairs: fallbackPairs, rawStatus: res.status });
                    return;
                }

                finish(res);
            } catch (err) {
                finish({ status: 5, pairCount: 0, pairs: [] });
            }
        };

        pendingRequests.set(reqId, {
            onMessage: handleWorker1Response,
            reject: () => finish({ status: 5, pairCount: 0, pairs: [] })
        });

        // Start Worker 1
        isW1Busy = true;
        w1.postMessage({ id: reqId, ...params, candidateOffset });
    });
}

export function preloadEngine(engineType) {
    getWorker1().postMessage({ type: 'PRELOAD', engineType });
    getCDCLActive().postMessage({ type: 'PRELOAD' });
    getCDCLSpare();
    getSATHunter().postMessage({ type: 'PRELOAD' });
}

export function preloadAllEngines() {
    getWorker1().postMessage({ type: 'PRELOAD', engineType: 'all' });
    getCDCLActive().postMessage({ type: 'PRELOAD' });
    getCDCLSpare();
    getSATHunter().postMessage({ type: 'PRELOAD' });
}
