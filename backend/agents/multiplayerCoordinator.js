const database = require('../database.js');
const RouteOptimizer = require('../ml/routeOptimizer.js');

class MultiplayerCoordinator {
    constructor(orchestrator, io, config = {}) {
        this.orchestrator = orchestrator;
        this.io = io;
        this.config = config;
        this.mpConfig = {
            aiMinDelayMs: 2000,
            aiMaxDelayMs: 12000,
            humanTimeoutMs: 25000,
            disconnectGraceMs: 6000,
            transitDurationMs: 30000,
            candidateRadiusKm: 50,
            ...(config.multiplayer || {})
        };

        this.routeOptimizer = new RouteOptimizer({
            ...(config.routing || {}),
            enableCaching: true
        });
        this.routeCache = new Map();

        // Node ownership registry: facilityId -> { socketId, playerId, displayName, claimedAt, disconnectTimer }
        this.ownership = new Map();
        // Socket tracking: socketId -> { playerId, displayName, facilityId }
        this.sockets = new Map();
        // Concurrent dispatches: requestId -> DispatchState
        this.activeDispatches = new Map();

        this._ensureHospitalInventories();
    }

    _ensureHospitalInventories() {
        const bloodGroups = this.config.bloodGroups || ['A+', 'A-', 'B+', 'B-', 'O+', 'O-', 'AB+', 'AB-'];
        this.orchestrator.hospitals.forEach(h => {
            if (!h.inventory) {
                h.inventory = {};
                bloodGroups.forEach(bg => {
                    h.inventory[bg] = Math.floor(Math.random() * 15) + 4;
                });
            }
        });
    }

    haversineDistance(lat1, lng1, lat2, lng2) {
        const R = 6371;
        const dLat = (lat2 - lat1) * Math.PI / 180;
        const dLng = (lng2 - lng1) * Math.PI / 180;
        const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLng / 2) * Math.sin(dLng / 2);
        return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    }

    getAllFacilities() {
        const banks = this.orchestrator.bloodBanks.map(b => ({
            ...b,
            facilityType: 'blood_bank'
        }));
        const hospitals = this.orchestrator.hospitals.map(h => ({
            ...h,
            facilityType: 'hospital'
        }));
        return [...hospitals, ...banks];
    }

    getFacility(facilityId) {
        const bank = this.orchestrator.bloodBanks.find(b => b.id === facilityId);
        if (bank) return { ...bank, facilityType: 'blood_bank', _ref: bank };
        const hosp = this.orchestrator.hospitals.find(h => h.id === facilityId);
        if (hosp) return { ...hosp, facilityType: 'hospital', _ref: hosp };
        return null;
    }

    getOwnershipSnapshot() {
        const result = {};
        for (const [facilityId, info] of this.ownership.entries()) {
            result[facilityId] = {
                playerId: info.playerId,
                displayName: info.displayName,
                claimedAt: info.claimedAt,
                disconnecting: Boolean(info.disconnectTimer)
            };
        }
        return result;
    }

    getActiveDispatchesSnapshot() {
        const list = [];
        const now = Date.now();
        for (const d of this.activeDispatches.values()) {
            list.push({
                requestId: d.requestId,
                requester: d.requester,
                bloodType: d.bloodType,
                units: d.units,
                condition: d.condition,
                status: d.status,
                routeVersion: d.routeVersion || 0,
                acceptedBy: d.acceptedBy ? {
                    id: d.acceptedBy.id,
                    name: d.acceptedBy.name,
                    facilityType: d.acceptedBy.facilityType
                } : null,
                waypoints: d.waypoints || [],
                distKm: d.distKm || 0,
                etaMin: d.etaMin || 0,
                startedAt: d.startedAt || null,
                elapsedMs: d.startedAt ? Math.max(0, now - d.startedAt) : 0,
                durationMs: d.durationMs || this.mpConfig.transitDurationMs,
                serverNow: now
            });
        }
        return list;
    }

    getSessionState(socketId) {
        const player = this.sockets.get(socketId);
        return {
            facilities: this.getAllFacilities().map(f => ({
                id: f.id,
                name: f.name,
                city: f.city,
                state: f.state || '',
                lat: f.lat,
                lng: f.lng,
                facilityType: f.facilityType,
                type: f.type || '',
                inventory: f.inventory || {}
            })),
            ownership: this.getOwnershipSnapshot(),
            myFacilityId: player ? player.facilityId : null,
            activeDispatches: this.getActiveDispatchesSnapshot(),
            connectedUsers: this.sockets.size,
            config: {
                system: this.config,
                multiplayer: this.mpConfig
            }
        };
    }

    registerSocket(socketId, { playerId, displayName } = {}) {
        const pid = playerId || socketId;
        const name = (displayName || '').trim() || `Operator-${pid.slice(0, 5)}`;

        // Check if this playerId is in disconnect grace period for a facility
        let restoredFacilityId = null;
        for (const [facilityId, owner] of this.ownership.entries()) {
            if (owner.playerId === pid) {
                if (owner.disconnectTimer) {
                    clearTimeout(owner.disconnectTimer);
                    owner.disconnectTimer = null;
                }
                owner.socketId = socketId;
                restoredFacilityId = facilityId;
                break;
            }
        }

        this.sockets.set(socketId, { playerId: pid, displayName: name, facilityId: restoredFacilityId });
        this.io.emit('users:count', { count: this.sockets.size });

        if (restoredFacilityId) {
            this.io.emit('ownership:updated', { ownership: this.getOwnershipSnapshot() });
            this._reemitPendingRingsForFacility(restoredFacilityId, socketId);
        }

        return { playerId: pid, displayName: name, restoredFacilityId };
    }

    _reemitPendingRingsForFacility(facilityId, socketId) {
        const facility = this.getFacility(facilityId);
        if (!facility) return;

        for (const dispatch of this.activeDispatches.values()) {
            if (dispatch.status === 'arrived' || dispatch.status === 'unfulfilled') continue;
            const cand = dispatch.candidates.get(facilityId);
            if (!cand || cand.responded || cand.dismissed) continue;

            const elapsed = Date.now() - cand.rungAt;
            const remainingTimeout = Math.max(2000, this.mpConfig.humanTimeoutMs - elapsed);
            this.io.to(socketId).emit('request:ring', {
                requestId: dispatch.requestId,
                requester: dispatch.requester,
                bloodType: dispatch.bloodType,
                units: dispatch.units,
                condition: dispatch.condition,
                urgencyScore: dispatch.urgencyScore,
                distKm: cand.distKm,
                etaMin: cand.etaMin,
                ownStock: (facility.inventory && facility.inventory[dispatch.bloodType]) || 0,
                timeoutMs: remainingTimeout
            });
        }
    }

    claimFacility(socketId, facilityId, displayName) {
        const player = this.sockets.get(socketId);
        if (!player) return { ok: false, error: 'Session not registered.' };

        const facility = this.getFacility(facilityId);
        if (!facility) return { ok: false, error: 'Facility not found.' };

        const existingOwner = this.ownership.get(facilityId);
        if (existingOwner && existingOwner.playerId !== player.playerId) {
            return { ok: false, error: `${facility.name} is already claimed by ${existingOwner.displayName}.` };
        }

        // Release any previously claimed facility by this player
        if (player.facilityId && player.facilityId !== facilityId) {
            this.releaseFacility(socketId, true);
        }

        if (displayName && displayName.trim()) {
            player.displayName = displayName.trim();
        }
        player.facilityId = facilityId;

        this.ownership.set(facilityId, {
            socketId,
            playerId: player.playerId,
            displayName: player.displayName,
            claimedAt: new Date().toISOString(),
            disconnectTimer: null
        });

        this.io.emit('ownership:updated', { ownership: this.getOwnershipSnapshot() });
        this._emitAgentLog('MonitoringAgent', `${player.displayName} claimed ${facility.name} (${facility.city}) [Human Mode].`);
        this._reemitPendingRingsForFacility(facilityId, socketId);

        return { ok: true, facilityId, facilityName: facility.name };
    }

    releaseFacility(socketId, immediate = true) {
        const player = this.sockets.get(socketId);
        if (!player || !player.facilityId) return { ok: false };

        const facilityId = player.facilityId;
        const owner = this.ownership.get(facilityId);
        if (owner && owner.socketId === socketId) {
            if (owner.disconnectTimer) {
                clearTimeout(owner.disconnectTimer);
                owner.disconnectTimer = null;
            }
            this.ownership.delete(facilityId);
            player.facilityId = null;

            const facility = this.getFacility(facilityId);
            this.io.emit('ownership:updated', { ownership: this.getOwnershipSnapshot() });
            if (facility) {
                this._emitAgentLog('MonitoringAgent', `${facility.name} reverted to Automated Mode.`);
            }

            if (immediate) {
                this._fallbackPendingRingsToAI(facilityId);
            }
            return { ok: true, facilityId };
        }
        return { ok: false };
    }

    handleDisconnect(socketId) {
        const player = this.sockets.get(socketId);
        if (!player) return;

        const facilityId = player.facilityId;
        this.sockets.delete(socketId);
        this.io.emit('users:count', { count: this.sockets.size });

        if (!facilityId) return;

        const owner = this.ownership.get(facilityId);
        if (!owner || owner.socketId !== socketId) return;

        // Grace period for accidental page refresh
        owner.disconnectTimer = setTimeout(() => {
            const currentOwner = this.ownership.get(facilityId);
            if (currentOwner && currentOwner.socketId === socketId) {
                this.ownership.delete(facilityId);
                const facility = this.getFacility(facilityId);
                this.io.emit('ownership:updated', { ownership: this.getOwnershipSnapshot() });
                if (facility) {
                    this._emitAgentLog('MonitoringAgent', `${facility.name} operator disconnected (grace expired) — reverted to Automated Mode.`);
                }
                this._fallbackPendingRingsToAI(facilityId);
            }
        }, this.mpConfig.disconnectGraceMs);
    }

    _fallbackPendingRingsToAI(facilityId) {
        for (const dispatch of this.activeDispatches.values()) {
            if (dispatch.status === 'arrived' || dispatch.status === 'unfulfilled') continue;
            const cand = dispatch.candidates.get(facilityId);
            if (!cand || cand.responded || cand.dismissed) continue;

            if (cand.timer) {
                clearTimeout(cand.timer);
                cand.timer = null;
            }

            // Immediately schedule AI autonomous response
            this._scheduleAICandidate(dispatch, cand, 500, 2500);
        }
    }

    async submitRequest({ requesterId, bloodType, units, condition = 'critical' }, requestedBySocketId = null) {
        const requester = this.getFacility(requesterId);
        if (!requester) {
            throw new Error(`Requesting facility not found: ${requesterId}`);
        }

        // 1. Request Agent Validation
        const allFacilities = this.getAllFacilities();
        const bloodGroups = this.config.bloodGroups || ['A+', 'A-', 'B+', 'B-', 'O+', 'O-', 'AB+', 'AB-'];
        const validatedReq = this.orchestrator.agents.request.processRequest(
            { hospitalId: requester.id, facilityId: requester.id, bloodType, units: Number(units), condition },
            allFacilities,
            bloodGroups
        );

        const requestId = validatedReq.id;

        // Persist emergency to SQLite
        await database.recordEmergency({
            id: requestId,
            hospitalId: requester.id,
            bloodGroup: bloodType,
            units: Number(units),
            condition,
            status: 'ringing',
            urgencyScore: validatedReq.urgencyScore || 80
        });

        this._emitAgentLog('RequestAgent', `New ${condition.toUpperCase()} request ${requestId} from ${requester.name} (${requester.city}): ${units} units of ${bloodType}.`);

        // 2. Discovery & Intelligence Agents
        const candidatesSorted = this._discoverEligibleCandidates(requester, bloodType, Number(units));
        this._emitAgentLog('DiscoveryAgent', `Found ${candidatesSorted.length} eligible facilities with >= ${units} units of ${bloodType}.`);
        this._emitAgentLog('IntelligenceAgent', `Evaluated urgency (${Math.round(validatedReq.urgencyScore || 80)}/100) and candidate ETAs.`);

        const dispatch = {
            requestId,
            requester: {
                id: requester.id,
                name: requester.name,
                city: requester.city,
                lat: requester.lat,
                lng: requester.lng,
                facilityType: requester.facilityType
            },
            bloodType,
            units: Number(units),
            condition,
            urgencyScore: validatedReq.urgencyScore || 80,
            status: 'ringing', // ringing | in_transit | arrived | unfulfilled
            candidates: new Map(),
            expandedOnce: false,
            routeVersion: 0,
            acceptedBy: null,
            waypoints: [],
            routeMetrics: null,
            distKm: 0,
            etaMin: Infinity,
            startedAt: null,
            durationMs: this.mpConfig.transitDurationMs,
            arrivalTimer: null,
            resolving: false
        };

        this.activeDispatches.set(requestId, dispatch);
        this.io.emit('metrics:update', this._getMetricsPayload());

        if (candidatesSorted.length === 0) {
            await this._markUnfulfilled(dispatch, 'No facilities in network have sufficient stock.');
            return { requestId, status: 'unfulfilled' };
        }

        // Initial batch: facilities within candidateRadiusKm, or expand to nearest 3+ if fewer than 3
        const withinRadius = candidatesSorted.filter(c => c.distKm <= this.mpConfig.candidateRadiusKm);
        const initialBatch = withinRadius.length >= 3 ? withinRadius : candidatesSorted.slice(0, Math.min(6, candidatesSorted.length));

        if (withinRadius.length < 3) {
            this._emitAgentLog('CoordinationAgent', `Fewer than 3 facilities within ${this.mpConfig.candidateRadiusKm}km — auto-expanded search to ${initialBatch.length} nearest facilities.`);
        }

        this._ringCandidates(dispatch, initialBatch);
        return { requestId, status: 'ringing', candidateCount: initialBatch.length };
    }

    _discoverEligibleCandidates(requester, bloodType, units, excludeIds = new Set()) {
        const all = this.getAllFacilities();
        return all
            .filter(f => f.id !== requester.id && !excludeIds.has(f.id))
            .filter(f => (f.inventory && (f.inventory[bloodType] || 0) >= units))
            .map(f => {
                const distKm = this.haversineDistance(requester.lat, requester.lng, f.lat, f.lng);
                const etaMin = Math.max(2, Math.round((distKm / 35) * 60));
                return {
                    facility: f,
                    distKm: Number(distKm.toFixed(2)),
                    etaMin
                };
            })
            .sort((a, b) => a.distKm - b.distKm);
    }

    _ringCandidates(dispatch, candidateList) {
        const now = Date.now();
        candidateList.forEach(item => {
            const fid = item.facility.id;
            const cand = {
                facilityId: fid,
                facility: item.facility,
                distKm: item.distKm,
                etaMin: item.etaMin,
                rungAt: now,
                responded: false,
                dismissed: false,
                timer: null
            };
            dispatch.candidates.set(fid, cand);

            const owner = this.ownership.get(fid);
            if (owner && !owner.disconnectTimer) {
                // Human-controlled facility: emit ring to their socket + start humanTimeoutMs fallback
                this.io.to(owner.socketId).emit('request:ring', {
                    requestId: dispatch.requestId,
                    requester: dispatch.requester,
                    bloodType: dispatch.bloodType,
                    units: dispatch.units,
                    condition: dispatch.condition,
                    urgencyScore: dispatch.urgencyScore,
                    distKm: cand.distKm,
                    etaMin: cand.etaMin,
                    ownStock: (item.facility.inventory && item.facility.inventory[dispatch.bloodType]) || 0,
                    timeoutMs: this.mpConfig.humanTimeoutMs
                });

                cand.timer = setTimeout(async () => {
                    if (cand.responded || cand.dismissed) return;
                    cand.timer = null;

                    await database.recordDecisionMetric({
                        requestId: dispatch.requestId,
                        facilityId: fid,
                        facilityType: item.facility.facilityType,
                        action: 'timeout',
                        decisionSource: 'human',
                        decisionLatencyMs: Date.now() - cand.rungAt,
                        etaMin: cand.etaMin
                    });

                    // Dismiss expired prompt on human client and fall back to AI
                    const currentOwner = this.ownership.get(fid);
                    if (currentOwner) {
                        this.io.to(currentOwner.socketId).emit('request:dismissed', {
                            requestId: dispatch.requestId,
                            reason: 'Response window timed out — falling back to automated dispatch.'
                        });
                    }
                    this._emitAgentLog('MonitoringAgent', `${item.facility.name} operator response timed out — falling back to automated dispatch.`);
                    this._scheduleAICandidate(dispatch, cand, 300, 1200);
                }, this.mpConfig.humanTimeoutMs);
            } else {
                // Unclaimed (AI): schedule randomized delay
                this._scheduleAICandidate(dispatch, cand, this.mpConfig.aiMinDelayMs, this.mpConfig.aiMaxDelayMs);
            }
        });
    }

    _scheduleAICandidate(dispatch, cand, minDelayMs, maxDelayMs) {
        if (cand.responded || cand.dismissed || dispatch.status === 'arrived' || dispatch.status === 'unfulfilled') return;
        const delay = minDelayMs + Math.random() * Math.max(0, maxDelayMs - minDelayMs);

        cand.timer = setTimeout(async () => {
            cand.timer = null;
            if (cand.responded || cand.dismissed || dispatch.status === 'arrived' || dispatch.status === 'unfulfilled') return;

            // Existing randomized acceptance probability (~40%)
            const willAccept = Math.random() < 0.40;
            const action = willAccept ? 'accept' : 'reject';

            await this.handleResponse({
                requestId: dispatch.requestId,
                facilityId: cand.facilityId,
                action,
                decisionSource: 'ai_autonomous'
            });
        }, delay);
    }

    async handleResponse({ requestId, facilityId, action, decisionSource = 'human', socketId = null }) {
        const dispatch = this.activeDispatches.get(requestId);
        if (!dispatch || dispatch.status === 'arrived' || dispatch.status === 'unfulfilled') {
            return { ok: false, error: 'Request is already closed.' };
        }

        const cand = dispatch.candidates.get(facilityId);
        if (!cand || cand.responded || cand.dismissed) {
            return { ok: false, error: 'Offer is no longer active for this facility.' };
        }

        // Verify ownership if human
        if (decisionSource === 'human' && socketId) {
            const owner = this.ownership.get(facilityId);
            if (!owner || owner.socketId !== socketId) {
                return { ok: false, error: 'You do not currently control this facility.' };
            }
        }

        const liveFacility = this.getFacility(facilityId);
        if (!liveFacility) {
            return { ok: false, error: 'Facility not found.' };
        }

        // Stock verification on Accept
        const availStock = (liveFacility.inventory && liveFacility.inventory[dispatch.bloodType]) || 0;
        if (action === 'accept' && availStock < dispatch.units) {
            cand.responded = true;
            if (cand.timer) { clearTimeout(cand.timer); cand.timer = null; }
            return { ok: false, error: `Insufficient ${dispatch.bloodType} stock (${availStock} available, ${dispatch.units} needed).` };
        }

        cand.responded = true;
        if (cand.timer) {
            clearTimeout(cand.timer);
            cand.timer = null;
        }

        const latencyMs = Date.now() - cand.rungAt;
        await database.recordDecisionMetric({
            requestId,
            facilityId,
            facilityType: liveFacility.facilityType,
            action,
            decisionSource,
            decisionLatencyMs: latencyMs,
            etaMin: cand.etaMin
        });

        if (action === 'reject') {
            this._emitAgentLog('RequestAgent', `${liveFacility.name} [${decisionSource === 'human' ? 'Operator' : 'Auto'}] declined request ${requestId}.`);
            await this._checkAllRejectedAndExpand(dispatch);
            return { ok: true, action: 'reject' };
        }

        // ── ACCEPTANCE PATH (Atomic resolution) ──
        this._emitAgentLog('RequestAgent', `${liveFacility.name} [${decisionSource === 'human' ? 'Operator' : 'Auto'}] ACCEPTED request ${requestId}!`);

        // Space out rapid AI mid-transit reroutes so routes render cleanly on the map
        if (dispatch.acceptedBy && decisionSource !== 'human') {
            const sinceLast = Date.now() - (dispatch.lastRerouteAt || dispatch.startedAt || 0);
            if (sinceLast < 1800) {
                await new Promise(r => setTimeout(r, 1800 - sinceLast));
            }
        }

        // Simple async mutex to prevent concurrent route-compute races on the same dispatch
        while (dispatch.resolving) {
            await new Promise(r => setTimeout(r, 25));
        }
        if (dispatch.status === 'arrived' || dispatch.status === 'unfulfilled') {
            return { ok: false, error: 'Request already completed.' };
        }
        dispatch.resolving = true;

        try {
            const versionAtStart = dispatch.routeVersion;

            if (!dispatch.acceptedBy) {
                // First acceptance -> start dispatch!
                const route = await this._fetchRouteSafe(
                    { lat: liveFacility.lat, lng: liveFacility.lng },
                    { lat: dispatch.requester.lat, lng: dispatch.requester.lng }
                );
                if (dispatch.status === 'arrived' || dispatch.status === 'unfulfilled' || versionAtStart !== dispatch.routeVersion) {
                    return { ok: false, error: 'Dispatch superseded during route computation.' };
                }

                const routeMetrics = this._buildRouteMetrics(route.waypoints);
                const etaMin = Math.max(1, Math.round(route.duration * 60));
                const durationMs = this._computeProportionalDuration(etaMin, route.distance);

                dispatch.routeVersion += 1;
                dispatch.status = 'in_transit';
                dispatch.acceptedBy = {
                    id: liveFacility.id,
                    name: liveFacility.name,
                    city: liveFacility.city,
                    lat: liveFacility.lat,
                    lng: liveFacility.lng,
                    facilityType: liveFacility.facilityType
                };
                dispatch.waypoints = routeMetrics.waypoints;
                dispatch.routeMetrics = routeMetrics;
                dispatch.distKm = Number(route.distance.toFixed(2));
                dispatch.etaMin = etaMin;
                dispatch.startedAt = Date.now();
                dispatch.durationMs = durationMs;

                // Selective timer cancellation: ONLY cancel facilities that cannot beat active ETA
                this._pruneSlowerCandidates(dispatch, etaMin, liveFacility.name);

                this._emitAgentLog('CoordinationAgent', `Dispatch locked to ${liveFacility.name} (${dispatch.distKm}km, ETA ${etaMin}m). Closer candidates remain eligible for mid-transit reroute.`);

                this.io.emit('dispatch:started', {
                    requestId: dispatch.requestId,
                    routeVersion: dispatch.routeVersion,
                    requester: dispatch.requester,
                    acceptedBy: dispatch.acceptedBy,
                    bloodType: dispatch.bloodType,
                    units: dispatch.units,
                    waypoints: dispatch.waypoints,
                    distKm: dispatch.distKm,
                    etaMin: dispatch.etaMin,
                    startedAt: dispatch.startedAt,
                    elapsedMs: 0,
                    durationMs: dispatch.durationMs,
                    serverNow: Date.now(),
                    decisionSource
                });

                this._scheduleArrival(dispatch);
                this.io.emit('metrics:update', this._getMetricsPayload());
                return { ok: true, action: 'accept', status: 'started' };
            } else {
                // Mid-transit reroute check: compare new supplier's ETA to requester against remaining ETA
                const remainingFraction = Math.max(0.05, 1 - this._getProgress(dispatch));
                const currentRemainingEta = dispatch.etaMin * remainingFraction;

                const newRoute = await this._fetchRouteSafe(
                    { lat: liveFacility.lat, lng: liveFacility.lng },
                    { lat: dispatch.requester.lat, lng: dispatch.requester.lng }
                );
                if (dispatch.status !== 'in_transit' || versionAtStart !== dispatch.routeVersion) {
                    return { ok: false, error: 'Dispatch already arrived or superseded.' };
                }

                const newEtaMin = Math.max(1, Math.round(newRoute.duration * 60));

                if (newEtaMin <= currentRemainingEta - 1) {
                    const prevName = dispatch.acceptedBy.name;
                    const routeMetrics = this._buildRouteMetrics(newRoute.waypoints);
                    const durationMs = this._computeProportionalDuration(newEtaMin, newRoute.distance);

                    dispatch.routeVersion += 1;
                    dispatch.acceptedBy = {
                        id: liveFacility.id,
                        name: liveFacility.name,
                        city: liveFacility.city,
                        lat: liveFacility.lat,
                        lng: liveFacility.lng,
                        facilityType: liveFacility.facilityType
                    };
                    dispatch.waypoints = routeMetrics.waypoints;
                    dispatch.routeMetrics = routeMetrics;
                    dispatch.distKm = Number(newRoute.distance.toFixed(2));
                    dispatch.etaMin = newEtaMin;
                    dispatch.startedAt = Date.now();
                    dispatch.lastRerouteAt = dispatch.startedAt;
                    dispatch.durationMs = durationMs;

                    this._pruneSlowerCandidates(dispatch, newEtaMin, liveFacility.name);

                    this._emitAgentLog('CoordinationAgent', `MID-TRANSIT REROUTE for ${requestId}: ${liveFacility.name} (ETA ${newEtaMin}m) beat ${prevName}!`);

                    this.io.emit('dispatch:rerouted', {
                        requestId: dispatch.requestId,
                        routeVersion: dispatch.routeVersion,
                        requester: dispatch.requester,
                        acceptedBy: dispatch.acceptedBy,
                        bloodType: dispatch.bloodType,
                        units: dispatch.units,
                        waypoints: dispatch.waypoints,
                        distKm: dispatch.distKm,
                        etaMin: dispatch.etaMin,
                        startedAt: dispatch.startedAt,
                        elapsedMs: 0,
                        durationMs: dispatch.durationMs,
                        serverNow: Date.now(),
                        decisionSource
                    });

                    this._scheduleArrival(dispatch);
                    return { ok: true, action: 'accept', status: 'rerouted' };
                } else {
                    // This acceptance is slower than the active route
                    const owner = this.ownership.get(facilityId);
                    if (owner) {
                        this.io.to(owner.socketId).emit('request:dismissed', {
                            requestId,
                            reason: `Faster route already active by ${dispatch.acceptedBy.name}.`
                        });
                    }
                    return { ok: true, action: 'accept', status: 'superseded' };
                }
            }
        } finally {
            dispatch.resolving = false;
        }
    }

    _pruneSlowerCandidates(dispatch, activeEtaMin, fulfillingName) {
        const remainingEta = dispatch.startedAt
            ? activeEtaMin * Math.max(0.05, 1 - this._getProgress(dispatch))
            : activeEtaMin;

        for (const [fid, cand] of dispatch.candidates.entries()) {
            if (cand.responded || cand.dismissed) continue;
            if (cand.etaMin >= remainingEta) {
                cand.dismissed = true;
                if (cand.timer) {
                    clearTimeout(cand.timer);
                    cand.timer = null;
                }
                const owner = this.ownership.get(fid);
                if (owner) {
                    this.io.to(owner.socketId).emit('request:dismissed', {
                        requestId: dispatch.requestId,
                        reason: `Request ${dispatch.requestId} already fulfilled by ${fulfillingName} (faster ETA).`
                    });
                }
            }
        }
    }

    async _fetchRouteSafe(src, dst) {
        const key = `${src.lat.toFixed(4)},${src.lng.toFixed(4)}->${dst.lat.toFixed(4)},${dst.lng.toFixed(4)}`;
        if (this.routeCache.has(key)) {
            return this.routeCache.get(key);
        }

        const baseUrl = (this.config.routing && this.config.routing.osrmBaseUrl) || 'https://router.project-osrm.org/route/v1/driving';
        try {
            if (typeof fetch !== 'undefined') {
                const controller = new AbortController();
                const timeoutId = setTimeout(() => controller.abort(), 2500);
                const url = `${baseUrl}/${src.lng},${src.lat};${dst.lng},${dst.lat}?overview=full&geometries=geojson&steps=false`;
                const response = await fetch(url, { signal: controller.signal });
                clearTimeout(timeoutId);
                if (response.ok) {
                    const data = await response.json();
                    if (data.code === 'Ok' && data.routes && data.routes.length > 0) {
                        const route = data.routes[0];
                        const result = {
                            waypoints: route.geometry.coordinates.map(c => ({ lat: c[1], lng: c[0] })),
                            distance: route.distance / 1000,
                            duration: route.duration / 3600,
                            realRoute: true
                        };
                        if (this.routeCache.size > 200) {
                            const firstKey = this.routeCache.keys().next().value;
                            this.routeCache.delete(firstKey);
                        }
                        this.routeCache.set(key, result);
                        return result;
                    }
                }
            }
        } catch (err) {
            // Fall through to RouteOptimizer local graph fallback
        }

        const fallback = this.routeOptimizer.fallbackToGraphAlgorithm(src, dst, 'astar');
        if (fallback && fallback.waypoints && fallback.waypoints.length >= 2) {
            this.routeCache.set(key, fallback);
            return fallback;
        }
        return this.orchestrator.agents.logistics._generateFallbackRoute(src, dst);
    }

    _buildRouteMetrics(rawWaypoints) {
        const waypoints = [];
        for (const wp of (rawWaypoints || [])) {
            const lat = Array.isArray(wp) ? wp[0] : wp.lat;
            const lng = Array.isArray(wp) ? wp[1] : wp.lng;
            if (waypoints.length === 0) {
                waypoints.push([lat, lng]);
            } else {
                const prev = waypoints[waypoints.length - 1];
                if (Math.hypot(lat - prev[0], lng - prev[1]) >= 1e-6) {
                    waypoints.push([lat, lng]);
                }
            }
        }
        const cumDist = [0];
        for (let i = 1; i < waypoints.length; i++) {
            const segM = this.haversineDistance(waypoints[i - 1][0], waypoints[i - 1][1], waypoints[i][0], waypoints[i][1]) * 1000;
            cumDist.push(cumDist[i - 1] + segM);
        }
        return {
            waypoints,
            cumDist,
            totalDistMeters: cumDist[cumDist.length - 1] || 0
        };
    }

    _computeProportionalDuration(etaMin, distKm) {
        const maxDur = this.mpConfig.transitDurationMs || 50000;
        const scaled = Math.round(Math.max(etaMin * 3200, distKm * 2200));
        return Math.min(maxDur, Math.max(22000, scaled));
    }

    _getProgress(dispatch) {
        if (!dispatch.startedAt || !dispatch.durationMs) return 0;
        return Math.min(1, Math.max(0, (Date.now() - dispatch.startedAt) / dispatch.durationMs));
    }

    _getCurrentAmbulancePos(dispatch) {
        const metrics = dispatch.routeMetrics;
        if (!metrics || !metrics.waypoints || metrics.waypoints.length === 0) return dispatch.requester;
        const wps = metrics.waypoints;
        if (wps.length === 1 || metrics.totalDistMeters <= 0) return { lat: wps[0][0], lng: wps[0][1] };

        const targetDist = this._getProgress(dispatch) * metrics.totalDistMeters;
        let lo = 0;
        let hi = metrics.cumDist.length - 2;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (metrics.cumDist[mid] <= targetDist) lo = mid;
            else hi = mid - 1;
        }
        const segLen = (metrics.cumDist[lo + 1] - metrics.cumDist[lo]) || 1;
        const t = Math.min(1, Math.max(0, (targetDist - metrics.cumDist[lo]) / segLen));
        return {
            lat: wps[lo][0] + (wps[lo + 1][0] - wps[lo][0]) * t,
            lng: wps[lo][1] + (wps[lo + 1][1] - wps[lo][1]) * t
        };
    }

    _scheduleArrival(dispatch) {
        if (dispatch.arrivalTimer) {
            clearTimeout(dispatch.arrivalTimer);
        }
        dispatch.arrivalTimer = setTimeout(async () => {
            dispatch.arrivalTimer = null;
            await this._completeDispatch(dispatch);
        }, dispatch.durationMs);
    }

    async _completeDispatch(dispatch) {
        if (dispatch.status === 'arrived' || dispatch.status === 'unfulfilled') return;
        dispatch.status = 'arrived';

        // Cancel any remaining candidate timers and dismiss remaining human prompts
        for (const [fid, cand] of dispatch.candidates.entries()) {
            if (cand.timer) { clearTimeout(cand.timer); cand.timer = null; }
            if (!cand.responded && !cand.dismissed) {
                cand.dismissed = true;
                const owner = this.ownership.get(fid);
                if (owner) {
                    this.io.to(owner.socketId).emit('request:dismissed', {
                        requestId: dispatch.requestId,
                        reason: `Request ${dispatch.requestId} completed by ${dispatch.acceptedBy.name}.`
                    });
                }
            }
        }

        // Deduct inventory ONLY from the final fulfilling facility upon arrival
        const finalFac = this.getFacility(dispatch.acceptedBy.id);
        if (finalFac && finalFac._ref && finalFac._ref.inventory) {
            const currentUnits = finalFac._ref.inventory[dispatch.bloodType] || 0;
            const updatedUnits = Math.max(0, currentUnits - dispatch.units);
            finalFac._ref.inventory[dispatch.bloodType] = updatedUnits;
            await database.setFacilityInventoryUnits(finalFac.id, dispatch.bloodType, updatedUnits);
        }

        await database.updateEmergencyStatus(dispatch.requestId, 'completed');
        this.orchestrator.completedEmergencies.push({ id: dispatch.requestId, completedAt: new Date().toISOString() });

        this._emitAgentLog('MonitoringAgent', `Delivery ${dispatch.requestId} ARRIVED! ${dispatch.units} units ${dispatch.bloodType} fulfilled by ${dispatch.acceptedBy.name}.`);

        this.io.emit('dispatch:arrived', {
            requestId: dispatch.requestId,
            acceptedBy: dispatch.acceptedBy,
            requester: dispatch.requester,
            bloodType: dispatch.bloodType,
            units: dispatch.units,
            updatedInventory: finalFac ? { facilityId: finalFac.id, inventory: finalFac._ref.inventory } : null
        });

        this.activeDispatches.delete(dispatch.requestId);
        this.io.emit('metrics:update', this._getMetricsPayload());
    }

    async _checkAllRejectedAndExpand(dispatch) {
        if (dispatch.acceptedBy || dispatch.status !== 'ringing') return;

        const anyPending = Array.from(dispatch.candidates.values()).some(c => !c.responded && !c.dismissed);
        if (anyPending) return;

        // All current candidates rejected or timed out -> expand radius once!
        if (!dispatch.expandedOnce) {
            dispatch.expandedOnce = true;
            const excludeIds = new Set(dispatch.candidates.keys());
            const nextNearest = this._discoverEligibleCandidates(dispatch.requester, dispatch.bloodType, dispatch.units, excludeIds).slice(0, 5);
            if (nextNearest.length > 0) {
                this._emitAgentLog('CoordinationAgent', `All initial candidates declined ${dispatch.requestId} — expanding search to ${nextNearest.length} next nearest facilities.`);
                this._ringCandidates(dispatch, nextNearest);
                return;
            }
        }

        await this._markUnfulfilled(dispatch, 'All eligible facilities declined or timed out.');
    }

    async _markUnfulfilled(dispatch, reason) {
        dispatch.status = 'unfulfilled';
        await database.updateEmergencyStatus(dispatch.requestId, 'unfulfilled');
        this._emitAgentLog('MonitoringAgent', `Request ${dispatch.requestId} UNFULFILLED: ${reason}`);
        this.io.emit('request:unfulfilled', {
            requestId: dispatch.requestId,
            requester: dispatch.requester,
            bloodType: dispatch.bloodType,
            units: dispatch.units,
            reason
        });
        this.activeDispatches.delete(dispatch.requestId);
        this.io.emit('metrics:update', this._getMetricsPayload());
    }

    _getMetricsPayload() {
        const base = this.orchestrator.getMetrics();
        return {
            ...base,
            activeEmergencies: this.activeDispatches.size,
            supplyHealth: 85
        };
    }

    _emitAgentLog(agent, message) {
        this.io.emit('agent:log', {
            agent,
            message,
            timestamp: new Date().toISOString()
        });
    }
}

module.exports = { MultiplayerCoordinator };
