document.addEventListener('DOMContentLoaded', () => {
    // ── Application State (Server-Authoritative) ──
    let map;
    let socket = null;
    let audioCtx = null;
    let audioOutNode = null;
    let audioUnlocked = false;
    let soundMuted = false;
    let lastUserMapInteraction = 0;

    let facilities = [];
    let hospitals = [];
    let bloodBanks = [];
    let ownership = {};
    let myFacilityId = null;

    let bloodBankMarkers = new Map();
    let hospitalMarkers = new Map();
    // Concurrent dispatches keyed by requestId: { routeLayer, vehicleMarker, animFrameId, waypoints, startedAt, durationMs, heading, units, acceptedBy }
    let dispatches = new Map();
    // Incoming ring cards keyed by requestId: { el, timerInterval }
    let ringCards = new Map();

    // Persistent playerId for refresh recovery within grace window
    let playerId = sessionStorage.getItem('typeo_player_id');
    if (!playerId) {
        playerId = 'P-' + Math.random().toString(36).slice(2, 10).toUpperCase();
        sessionStorage.setItem('typeo_player_id', playerId);
    }

    // Lobby filter state
    let lobbyFilter = 'all';
    let lobbySearchQuery = '';

    // DOM Elements
    const elements = {
        agentLogFeed: document.getElementById('agent-log-feed'),
        kpiActiveEmergencies: document.getElementById('kpi-active-emergencies'),
        kpiAvgEta: document.getElementById('kpi-avg-eta'),
        kpiSupplyHealth: document.getElementById('kpi-supply-health'),
        kpiSupplyBar: document.getElementById('kpi-supply-bar'),
        requestForm: document.getElementById('emergency-form'),
        hospitalSelect: document.getElementById('req-hospital'),
        roleHint: document.getElementById('req-role-hint'),
        bloodTypeSelect: document.getElementById('req-blood-type'),
        unitsInput: document.getElementById('req-units'),
        conditionSelect: document.getElementById('req-condition'),
        dispatchBtn: document.getElementById('btn-auto-dispatch'),
        routeInfoBody: document.getElementById('route-info-body'),
        routeResultBadge: document.getElementById('route-result'),
        timelineTitle: document.getElementById('timeline-title'),
        timelineEta: document.getElementById('timeline-eta'),
        // Multiplayer UI
        lobbyOverlay: document.getElementById('lobby-modal-overlay'),
        lobbyList: document.getElementById('lobby-facility-list'),
        lobbySearch: document.getElementById('lobby-search'),
        lobbyDisplayName: document.getElementById('lobby-display-name'),
        joinSpectatorBtn: document.getElementById('btn-join-spectator'),
        mpRoleDot: document.getElementById('mp-role-dot'),
        mpRoleText: document.getElementById('mp-role-text'),
        mpUsersCount: document.getElementById('mp-users-count'),
        mpMuteBtn: document.getElementById('mp-mute-btn'),
        mpSwitchBtn: document.getElementById('mp-switch-btn'),
        mpReleaseBtn: document.getElementById('mp-release-btn'),
        incomingInbox: document.getElementById('incoming-requests-inbox')
    };

    // ── Web Audio API Loud Cross-Device Alert Engine (Desktop + Mobile) ──
    function ensureAudioContext() {
        const AudioContextClass = window.AudioContext || window.webkitAudioContext;
        if (!AudioContextClass) return null;
        if (!audioCtx) {
            audioCtx = new AudioContextClass();
            const compressor = audioCtx.createDynamicsCompressor();
            compressor.threshold.setValueAtTime(-14, audioCtx.currentTime);
            compressor.knee.setValueAtTime(10, audioCtx.currentTime);
            compressor.ratio.setValueAtTime(10, audioCtx.currentTime);
            compressor.attack.setValueAtTime(0.002, audioCtx.currentTime);
            compressor.release.setValueAtTime(0.15, audioCtx.currentTime);

            const masterGain = audioCtx.createGain();
            masterGain.gain.setValueAtTime(1.0, audioCtx.currentTime);

            compressor.connect(masterGain);
            masterGain.connect(audioCtx.destination);
            audioOutNode = compressor;
        }
        return audioCtx;
    }

    function unlockAudio() {
        try {
            const ctx = ensureAudioContext();
            if (!ctx) return;
            if (ctx.state === 'suspended') {
                ctx.resume().catch(() => {});
            }
            if (!audioUnlocked) {
                // Silent 1-sample buffer unlocks hardware output on iOS Safari & Android Chrome
                const buf = ctx.createBuffer(1, 1, 22050);
                const src = ctx.createBufferSource();
                src.buffer = buf;
                src.connect(ctx.destination);
                src.start(0);
                audioUnlocked = true;
            }
        } catch (e) {
            console.warn('AudioContext init failed:', e);
        }
    }

    function scheduleChimeTones(ctx, kind) {
        if (!ctx || !audioOutNode || ctx.state !== 'running') return;
        const now = ctx.currentTime + 0.01;

        // Warm low-pass filter so dual-oscillator ambulance sirens sound crisp and punchy without harsh buzz
        const filter = ctx.createBiquadFilter();
        filter.type = 'lowpass';
        filter.frequency.setValueAtTime(2400, now);
        filter.Q.setValueAtTime(1.8, now);
        filter.connect(audioOutNode);

        const oscMain = ctx.createOscillator();
        const oscSub = ctx.createOscillator();
        const env = ctx.createGain();
        oscMain.type = 'sawtooth';
        oscSub.type = 'triangle';
        oscMain.connect(env);
        oscSub.connect(env);
        env.connect(filter);

        let totalDur = 1.05;
        if (kind === 'dispatch') {
            // Classic two-tone Hi-Lo Ambulance Emergency Siren (two crisp cycles)
            totalDur = 1.15;
            env.gain.setValueAtTime(0.001, now);
            env.gain.exponentialRampToValueAtTime(0.75, now + 0.03);
            env.gain.setValueAtTime(0.75, now + 1.02);
            env.gain.exponentialRampToValueAtTime(0.0001, now + totalDur);

            oscMain.frequency.setValueAtTime(770, now);
            oscSub.frequency.setValueAtTime(385, now);
            oscMain.frequency.setValueAtTime(960, now + 0.27);
            oscSub.frequency.setValueAtTime(480, now + 0.27);
            oscMain.frequency.setValueAtTime(770, now + 0.55);
            oscSub.frequency.setValueAtTime(385, now + 0.55);
            oscMain.frequency.setValueAtTime(960, now + 0.82);
            oscSub.frequency.setValueAtTime(480, now + 0.82);
        } else if (kind === 'reroute') {
            // Short upward ambulance chirp/yelp
            totalDur = 0.48;
            env.gain.setValueAtTime(0.001, now);
            env.gain.exponentialRampToValueAtTime(0.68, now + 0.02);
            env.gain.setValueAtTime(0.68, now + 0.40);
            env.gain.exponentialRampToValueAtTime(0.0001, now + totalDur);

            oscMain.frequency.setValueAtTime(660, now);
            oscMain.frequency.exponentialRampToValueAtTime(1260, now + 0.21);
            oscMain.frequency.setValueAtTime(660, now + 0.24);
            oscMain.frequency.exponentialRampToValueAtTime(1260, now + 0.45);

            oscSub.frequency.setValueAtTime(330, now);
            oscSub.frequency.exponentialRampToValueAtTime(630, now + 0.21);
            oscSub.frequency.setValueAtTime(330, now + 0.24);
            oscSub.frequency.exponentialRampToValueAtTime(630, now + 0.45);
        } else {
            // Urgent Wail/Yelp Ambulance Ring Siren (incoming hospital request alert)
            totalDur = 1.45;
            env.gain.setValueAtTime(0.001, now);
            env.gain.exponentialRampToValueAtTime(0.88, now + 0.03);
            env.gain.setValueAtTime(0.88, now + 1.32);
            env.gain.exponentialRampToValueAtTime(0.0001, now + totalDur);

            [0, 0.36, 0.72, 1.08].forEach((offset) => {
                const t = now + offset;
                oscMain.frequency.setValueAtTime(640, t);
                oscMain.frequency.exponentialRampToValueAtTime(1220, t + 0.17);
                oscMain.frequency.exponentialRampToValueAtTime(640, t + 0.34);
                oscSub.frequency.setValueAtTime(320, t);
                oscSub.frequency.exponentialRampToValueAtTime(610, t + 0.17);
                oscSub.frequency.exponentialRampToValueAtTime(320, t + 0.34);
            });
        }

        oscMain.start(now);
        oscSub.start(now);
        oscMain.stop(now + totalDur + 0.04);
        oscSub.stop(now + totalDur + 0.04);

        if (navigator && typeof navigator.vibrate === 'function') {
            try {
                if (kind === 'ring') navigator.vibrate([200, 90, 200, 90, 200]);
                else if (kind === 'dispatch') navigator.vibrate([110, 60, 110]);
            } catch (_) {}
        }
    }

    function playRingBell(kind = 'ring') {
        if (soundMuted) return;
        try {
            const ctx = ensureAudioContext();
            if (!ctx) return;
            if (ctx.state === 'suspended') {
                ctx.resume().then(() => {
                    scheduleChimeTones(ctx, kind);
                }).catch(() => {});
            } else {
                scheduleChimeTones(ctx, kind);
            }
        } catch (e) {
            // Ignore audio errors
        }
    }

    // ── Initialization ──
    function init() {
        initMap();
        initSocket();
        initLobbyControls();
        initDatabaseModal();

        if (elements.requestForm) {
            elements.requestForm.addEventListener('submit', (e) => {
                e.preventDefault();
                handleRequestSubmit();
            });
        }

        const sidebarToggleBtn = document.getElementById('sidebar-toggle');
        if (sidebarToggleBtn) {
            sidebarToggleBtn.addEventListener('click', (e) => {
                const sidebar = e.currentTarget.closest('.eoc-sidebar');
                if (sidebar) sidebar.classList.toggle('collapsed');
            });
        }

        // Unlock audio cleanly on any first tap/click on mobile or desktop
        ['touchstart', 'pointerdown', 'click', 'keydown'].forEach(evt => {
            document.addEventListener(evt, unlockAudio, { capture: true, passive: true });
        });

        // Collapsible Live Feed (auto-minimized on mobile)
        const feedPanel = document.getElementById('live-feed-panel');
        const feedToggleBtn = document.getElementById('feed-toggle-btn');
        if (feedPanel && feedToggleBtn) {
            if (window.innerWidth <= 768) {
                feedPanel.classList.add('minimized');
            }
            feedToggleBtn.addEventListener('click', () => {
                feedPanel.classList.toggle('minimized');
            });
        }

        // Start with sidebar collapsed on phones so map & lobby are unobstructed
        if (window.innerWidth <= 768) {
            const sidebar = document.querySelector('.eoc-sidebar');
            if (sidebar) sidebar.classList.add('collapsed');
        }
    }

    // ── Socket.IO Connection & Event Handlers ──
    function initSocket() {
        socket = io(); // Uses current window.location.origin automatically

        socket.on('connect', () => {
            const displayName = (elements.lobbyDisplayName && elements.lobbyDisplayName.value) || '';
            socket.emit('session:join', { playerId, displayName }, (res) => {
                if (res && res.ok && res.state) {
                    hydrateSessionState(res.state);
                    if (res.restoredFacilityId && elements.lobbyOverlay) {
                        elements.lobbyOverlay.style.display = 'none';
                    }
                }
            });
        });

        socket.on('session:state', (state) => {
            hydrateSessionState(state);
        });

        socket.on('users:count', ({ count }) => {
            if (elements.mpUsersCount) elements.mpUsersCount.textContent = count;
        });

        socket.on('ownership:updated', ({ ownership: newOwnership }) => {
            ownership = newOwnership || {};
            renderLobbyList();
            refreshMarkerPopups();
            updateRoleUI();
        });

        socket.on('agent:log', (logData) => {
            addAgentLog(logData);
        });

        socket.on('metrics:update', (metrics) => {
            if (elements.kpiActiveEmergencies) {
                elements.kpiActiveEmergencies.textContent = metrics.activeEmergencies ?? 0;
            }
            if (elements.kpiSupplyHealth) {
                elements.kpiSupplyHealth.textContent = `${metrics.supplyHealth || 85}% Optimal`;
            }
        });

        socket.on('request:ring', (ringData) => {
            playRingBell('ring');
            renderIncomingRingCard(ringData);
        });

        socket.on('request:dismissed', ({ requestId, reason }) => {
            removeRingCard(requestId, reason);
        });

        socket.on('request:unfulfilled', ({ requestId, requester, reason }) => {
            removeRingCard(requestId, reason);
            addAgentLog({
                agent: 'MonitoringAgent',
                message: `Request ${requestId} (${requester.name}) unfulfilled: ${reason}`
            });
        });

        socket.on('dispatch:started', (payload) => {
            startOrUpdateDispatchVisual(payload, false);
        });

        socket.on('dispatch:rerouted', (payload) => {
            playRingBell('reroute');
            startOrUpdateDispatchVisual(payload, true);
        });

        socket.on('dispatch:arrived', (payload) => {
            removeRingCard(payload.requestId);
            if (payload.updatedInventory) {
                const fac = facilities.find(f => f.id === payload.updatedInventory.facilityId);
                if (fac) fac.inventory = payload.updatedInventory.inventory;
                const bb = bloodBanks.find(b => b.id === payload.updatedInventory.facilityId);
                if (bb) bb.inventory = payload.updatedInventory.inventory;
            }
            completeDispatchVisual(payload);
        });
    }

    function hydrateSessionState(state) {
        facilities = state.facilities || [];
        hospitals = facilities.filter(f => f.facilityType === 'hospital');
        bloodBanks = facilities.filter(f => f.facilityType === 'blood_bank');
        ownership = state.ownership || {};
        myFacilityId = state.myFacilityId || null;

        if (elements.mpUsersCount && state.connectedUsers !== undefined) {
            elements.mpUsersCount.textContent = state.connectedUsers;
        }

        plotMarkers();
        renderLobbyList();
        updateRoleUI();

        // Sync any in-flight dispatches when joining mid-session
        if (Array.isArray(state.activeDispatches)) {
            state.activeDispatches.forEach(d => {
                if (d.status === 'in_transit' && d.waypoints && d.waypoints.length > 1) {
                    startOrUpdateDispatchVisual(d, false);
                }
            });
        }
    }

    // ── Lobby & Role Management ──
    function initLobbyControls() {
        if (elements.lobbySearch) {
            elements.lobbySearch.addEventListener('input', (e) => {
                lobbySearchQuery = e.target.value.trim().toLowerCase();
                renderLobbyList();
            });
        }

        document.querySelectorAll('.lobby-tab').forEach(btn => {
            btn.addEventListener('click', () => {
                document.querySelectorAll('.lobby-tab').forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                lobbyFilter = btn.dataset.filter || 'all';
                renderLobbyList();
            });
        });

        if (elements.joinSpectatorBtn) {
            elements.joinSpectatorBtn.addEventListener('click', () => {
                unlockAudio();
                if (myFacilityId && socket) {
                    socket.emit('facility:release', () => {
                        myFacilityId = null;
                        updateRoleUI();
                    });
                }
                if (elements.lobbyOverlay) elements.lobbyOverlay.style.display = 'none';
            });
        }

        if (elements.mpSwitchBtn) {
            elements.mpSwitchBtn.addEventListener('click', () => {
                unlockAudio();
                renderLobbyList();
                if (elements.lobbyOverlay) elements.lobbyOverlay.style.display = 'flex';
            });
        }

        if (elements.mpReleaseBtn) {
            elements.mpReleaseBtn.addEventListener('click', () => {
                if (!socket || !myFacilityId) return;
                socket.emit('facility:release', (res) => {
                    if (res && res.ok) {
                        myFacilityId = null;
                        clearAllRingCards();
                        updateRoleUI();
                    }
                });
            });
        }

        if (elements.mpMuteBtn) {
            const bellOnSvg = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>';
            const bellOffSvg = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13.73 21a2 2 0 0 1-3.46 0"/><path d="M18.63 13A17.89 17.89 0 0 1 18 8"/><path d="M6.26 6.26A5.86 5.86 0 0 0 6 8c0 7-3 9-3 9h14"/><path d="M18 8a6 6 0 0 0-9.33-5"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
            elements.mpMuteBtn.addEventListener('click', () => {
                unlockAudio();
                soundMuted = !soundMuted;
                elements.mpMuteBtn.classList.toggle('muted', soundMuted);
                elements.mpMuteBtn.innerHTML = soundMuted ? bellOffSvg : bellOnSvg;
                elements.mpMuteBtn.title = soundMuted ? 'Unmute Alert Sound' : 'Mute Alert Sound';
                if (!soundMuted) playRingBell('reroute');
            });
        }
    }

    function renderLobbyList() {
        if (!elements.lobbyList) return;
        const filtered = facilities.filter(f => {
            if (lobbyFilter !== 'all' && f.facilityType !== lobbyFilter) return false;
            if (lobbySearchQuery) {
                const hay = `${f.name} ${f.city} ${f.id}`.toLowerCase();
                if (!hay.includes(lobbySearchQuery)) return false;
            }
            return true;
        });

        elements.lobbyList.innerHTML = '';
        filtered.forEach(f => {
            const owner = ownership[f.id];
            const isMine = f.id === myFacilityId;
            const isOccupied = Boolean(owner) && !isMine;

            const card = document.createElement('div');
            card.className = `lobby-facility-card${isOccupied ? ' occupied' : ''}`;
            const typeLabel = f.facilityType === 'blood_bank' ? 'Blood Bank' : 'Hospital';
            const badgeHtml = isOccupied
                ? `<span class="badge-human">Occupied - ${owner.displayName}</span>`
                : isMine
                    ? `<span class="badge-human">Your Facility</span>`
                    : `<span class="badge-ai">Available &bull; Auto</span>`;

            card.innerHTML = `
                <div>
                    <div class="lobby-fac-title">${f.name}</div>
                    <div class="lobby-fac-meta">${f.city} &bull; ${typeLabel} (${f.id})</div>
                </div>
                <div class="lobby-fac-badges">
                    ${badgeHtml}
                    <span style="font-size:0.68rem; color:#64748b;">O+: ${(f.inventory && f.inventory['O+']) || 0}u</span>
                </div>
            `;

            if (!isOccupied) {
                card.addEventListener('click', () => {
                    unlockAudio();
                    const displayName = (elements.lobbyDisplayName && elements.lobbyDisplayName.value) || '';
                    socket.emit('facility:claim', { facilityId: f.id, displayName }, (res) => {
                        if (res && res.ok) {
                            myFacilityId = res.facilityId;
                            updateRoleUI();
                            if (elements.lobbyOverlay) elements.lobbyOverlay.style.display = 'none';
                            map.flyTo([f.lat, f.lng], 12, { animate: true, duration: 0.9 });
                        } else {
                            alert((res && res.error) || 'Could not claim facility.');
                        }
                    });
                });
            }

            elements.lobbyList.appendChild(card);
        });
    }

    function updateRoleUI() {
        const myFac = facilities.find(f => f.id === myFacilityId);

        if (myFac) {
            if (elements.mpRoleDot) elements.mpRoleDot.classList.add('human');
            if (elements.mpRoleText) elements.mpRoleText.textContent = `Controlling: ${myFac.name} (${myFac.city})`;
            if (elements.mpReleaseBtn) elements.mpReleaseBtn.style.display = 'inline-block';

            if (elements.hospitalSelect) {
                elements.hospitalSelect.innerHTML = `<option value="${myFac.id}">${myFac.name} (${myFac.city})</option>`;
                elements.hospitalSelect.value = myFac.id;
                elements.hospitalSelect.disabled = true;
            }
            if (elements.dispatchBtn) elements.dispatchBtn.disabled = false;
            if (elements.roleHint) {
                elements.roleHint.textContent = `Locked to your claimed facility (${myFac.id}).`;
                elements.roleHint.style.color = '#34d399';
            }
        } else {
            if (elements.mpRoleDot) elements.mpRoleDot.classList.remove('human');
            if (elements.mpRoleText) elements.mpRoleText.textContent = 'Spectator Mode';
            if (elements.mpReleaseBtn) elements.mpReleaseBtn.style.display = 'none';

            if (elements.hospitalSelect) {
                elements.hospitalSelect.innerHTML = `<option value="">Spectator Mode (Read-Only)</option>`;
                elements.hospitalSelect.disabled = true;
            }
            if (elements.dispatchBtn) elements.dispatchBtn.disabled = true;
            if (elements.roleHint) {
                elements.roleHint.textContent = 'Spectators cannot submit requests. Claim a facility first.';
                elements.roleHint.style.color = '#94a3b8';
            }
        }
    }

    // ── Request Submission (Human-Initiated -> Server) ──
    function handleRequestSubmit() {
        if (!socket || !myFacilityId) {
            alert('Please claim a Hospital or Blood Bank first.');
            return;
        }
        unlockAudio();
        playRingBell('dispatch');
        const bloodType = elements.bloodTypeSelect.value;
        const units = parseInt(elements.unitsInput.value, 10) || 1;
        const condition = elements.conditionSelect.value;

        const sidebar = document.querySelector('.eoc-sidebar');
        if (sidebar) sidebar.classList.add('collapsed');

        const dispatchBtnDefaultHtml = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg><span>DISPATCH OPTIMAL ROUTE</span>';
        elements.dispatchBtn.disabled = true;
        elements.dispatchBtn.classList.add('loading');
        elements.dispatchBtn.textContent = 'BROADCASTING REQUEST...';

        updateTimeline('received');

        socket.emit('request:submit', { bloodType, units, condition }, (res) => {
            elements.dispatchBtn.disabled = !myFacilityId;
            elements.dispatchBtn.classList.remove('loading');
            elements.dispatchBtn.innerHTML = dispatchBtnDefaultHtml;

            if (!res || !res.ok) {
                addAgentLog({ agent: 'RequestAgent', message: (res && res.error) || 'Failed to submit request.' });
                return;
            }
            updateTimeline('discovered');
            if (elements.timelineTitle) {
                elements.timelineTitle.textContent = `Ringing ${res.candidateCount || 0} facilities (${units}u ${bloodType})...`;
            }
            if (elements.timelineEta) {
                elements.timelineEta.textContent = 'ETA: Calculating...';
            }
            if (elements.routeInfoBody) {
                elements.routeInfoBody.innerHTML = `
                    <div style="font-size:0.8rem; line-height:1.6; color:#94a3b8;">
                        <div><b>Request:</b> ${res.requestId}</div>
                        <div><b>Status:</b> <span style="color:#fbbf24;">Ringing ${res.candidateCount || 0} facilities...</span></div>
                        <div><b>Blood Type:</b> ${units} Units ${bloodType}</div>
                    </div>
                `;
            }
        });
    }

    // ── Incoming Ring Cards (Uber/Ola Prompt) ──
    function renderIncomingRingCard(ring) {
        if (!elements.incomingInbox) return;
        removeRingCard(ring.requestId);

        const hasStock = (ring.ownStock || 0) >= ring.units;
        const card = document.createElement('div');
        card.className = 'ring-card';
        card.dataset.requestId = ring.requestId;

        const expiresAt = Date.now() + (ring.timeoutMs || 25000);
        const totalMs = ring.timeoutMs || 25000;

        card.innerHTML = `
            <div class="ring-card-header">
                <span class="ring-badge">${ring.condition.toUpperCase()} &bull; ${ring.units}u ${ring.bloodType}</span>
                <span class="ring-timer-text" id="timer-${ring.requestId}">${Math.ceil(totalMs / 1000)}s</span>
            </div>
            <div class="ring-card-body">
                <div><b>From:</b> ${ring.requester.name} (${ring.requester.city})</div>
                <div><b>Distance:</b> ${ring.distKm} km &bull; <b>Est. ETA:</b> ${ring.etaMin} min</div>
                <div><b>Your ${ring.bloodType} Stock:</b> <span style="color:${hasStock ? '#34d399' : '#f87171'}; font-weight:700;">${ring.ownStock} units</span></div>
            </div>
            <div class="ring-countdown-track">
                <div class="ring-countdown-fill" id="bar-${ring.requestId}"></div>
            </div>
            <div class="ring-card-actions">
                <button type="button" class="ring-btn-accept" ${hasStock ? '' : 'disabled title="Insufficient stock"'}>${hasStock ? 'Accept & Dispatch' : 'Insufficient Stock'}</button>
                <button type="button" class="ring-btn-reject">Reject</button>
            </div>
        `;

        const acceptBtn = card.querySelector('.ring-btn-accept');
        const rejectBtn = card.querySelector('.ring-btn-reject');

        if (acceptBtn) {
            acceptBtn.addEventListener('click', () => {
                acceptBtn.disabled = true;
                rejectBtn.disabled = true;
                socket.emit('request:respond', { requestId: ring.requestId, action: 'accept' }, (res) => {
                    if (!res || !res.ok) {
                        addAgentLog({ agent: 'RequestAgent', message: (res && res.error) || 'Accept failed.' });
                    }
                    removeRingCard(ring.requestId);
                });
            });
        }

        if (rejectBtn) {
            rejectBtn.addEventListener('click', () => {
                acceptBtn.disabled = true;
                rejectBtn.disabled = true;
                socket.emit('request:respond', { requestId: ring.requestId, action: 'reject' }, () => {
                    removeRingCard(ring.requestId);
                });
            });
        }

        elements.incomingInbox.prepend(card);

        const intervalId = setInterval(() => {
            const rem = Math.max(0, expiresAt - Date.now());
            const pct = (rem / totalMs) * 100;
            const timerEl = document.getElementById(`timer-${ring.requestId}`);
            const barEl = document.getElementById(`bar-${ring.requestId}`);
            if (timerEl) timerEl.textContent = `${Math.ceil(rem / 1000)}s`;
            if (barEl) barEl.style.width = `${pct}%`;
            if (rem <= 0) removeRingCard(ring.requestId);
        }, 250);

        ringCards.set(ring.requestId, { el: card, intervalId });
    }

    function removeRingCard(requestId, reason = null) {
        const entry = ringCards.get(requestId);
        if (!entry) return;
        clearInterval(entry.intervalId);
        if (entry.el && entry.el.parentNode) {
            entry.el.parentNode.removeChild(entry.el);
        }
        ringCards.delete(requestId);
        if (reason) {
            addAgentLog({ agent: 'CoordinationAgent', message: reason });
        }
    }

    function clearAllRingCards() {
        for (const id of Array.from(ringCards.keys())) {
            removeRingCard(id);
        }
    }

    // ── Synchronized Multi-Dispatch Map & Ambulance Animation ──
    function haversineMeters(lat1, lng1, lat2, lng2) {
        const R = 6371000;
        const rad = Math.PI / 180;
        const dLat = (lat2 - lat1) * rad;
        const dLng = (lng2 - lng1) * rad;
        const a = Math.sin(dLat / 2) ** 2 +
            Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
        return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    }

    function buildArcLengthMetrics(rawWaypoints) {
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
            cumDist.push(cumDist[i - 1] + haversineMeters(waypoints[i - 1][0], waypoints[i - 1][1], waypoints[i][0], waypoints[i][1]));
        }
        return {
            waypoints,
            cumDist,
            totalDistMeters: cumDist[cumDist.length - 1] || 0
        };
    }

    function getPointAtDistance(metrics, targetDist) {
        const { waypoints, cumDist, totalDistMeters } = metrics;
        if (waypoints.length === 0) return { lat: 0, lng: 0, segIdx: 0 };
        if (waypoints.length === 1 || totalDistMeters <= 0) return { lat: waypoints[0][0], lng: waypoints[0][1], segIdx: 0 };
        const clamped = Math.min(totalDistMeters, Math.max(0, targetDist));
        let lo = 0;
        let hi = cumDist.length - 2;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (cumDist[mid] <= clamped) lo = mid;
            else hi = mid - 1;
        }
        const segLen = (cumDist[lo + 1] - cumDist[lo]) || 1;
        const t = Math.min(1, Math.max(0, (clamped - cumDist[lo]) / segLen));
        return {
            lat: lerp(waypoints[lo][0], waypoints[lo + 1][0], t),
            lng: lerp(waypoints[lo][1], waypoints[lo + 1][1], t),
            segIdx: lo
        };
    }

    function frameRouteRespectfully(bounds) {
        if (!map || !bounds || !bounds.isValid()) return;
        const sidePad = window.innerWidth >= 1150 ? 140 : 40;
        const bottomPad = window.innerWidth <= 768 ? 145 : 130;
        map.stop();
        map.flyToBounds(bounds, {
            paddingTopLeft: [sidePad, 85],
            paddingBottomRight: [sidePad, bottomPad],
            maxZoom: 15,
            animate: true,
            duration: 0.65,
            easeLinearity: 0.25
        });
    }

    function formatEta(etaMin) {
        return etaMin === 1 ? '1 min' : `${etaMin} mins`;
    }

    function startOrUpdateDispatchVisual(payload, isReroute) {
        const { requestId, waypoints: rawWaypoints, distKm, etaMin, acceptedBy, requester, bloodType, units, elapsedMs, durationMs } = payload;
        const metrics = buildArcLengthMetrics(rawWaypoints);
        const waypoints = metrics.waypoints;

        // Always update UI info panel & timeline immediately (even for co-located same-campus transfers)
        updateTimeline('dispatched');
        const etaLabel = formatEta(etaMin);
        if (elements.routeInfoBody) {
            elements.routeInfoBody.innerHTML = `
                <div style="font-size:0.8rem; line-height:1.6; color:#e2e8f0;">
                    <div><b>Request:</b> ${requestId} ${isReroute ? '<span style="color:#fbbf24;">(REROUTED)</span>' : ''}</div>
                    <div><b>Fulfilling:</b> <span style="color:#34d399;">${acceptedBy.name}</span></div>
                    <div><b>Requester:</b> ${requester.name}</div>
                    <div><b>Allocation:</b> ${units} Units ${bloodType}</div>
                    <div><b>Distance:</b> ${distKm} km | <b>ETA:</b> ${etaLabel}</div>
                </div>
            `;
        }
        if (elements.routeResultBadge) {
            elements.routeResultBadge.style.display = 'block';
            elements.routeResultBadge.classList.add('visible');
            elements.routeResultBadge.innerHTML = `<b>${isReroute ? 'Rerouted' : 'Route Confirmed'}:</b> ${acceptedBy.name} (${etaLabel})`;
        }
        if (elements.timelineTitle) elements.timelineTitle.textContent = `Mission: ${acceptedBy.name} → ${requester.name}`;
        if (elements.timelineEta) elements.timelineEta.textContent = `ETA: ${etaLabel}`;

        if (waypoints.length < 2) {
            // Co-located facilities (same coordinates): stop prior animation cleanly without dropping UI state
            const existing = dispatches.get(requestId);
            if (existing) {
                if (existing.animFrameId) cancelAnimationFrame(existing.animFrameId);
                if (existing.routeLayer) existing.routeLayer.setLatLngs([]);
                if (existing.vehicleMarker) {
                    existing.vehicleMarker.setLatLng([requester.lat, requester.lng]);
                    existing.vehicleMarker.setTooltipContent(`${acceptedBy.name} → ${requester.name} (On-site)`);
                }
            }
            return;
        }

        let visual = dispatches.get(requestId);
        if (visual && visual.animFrameId) {
            cancelAnimationFrame(visual.animFrameId);
            visual.animFrameId = null;
        }

        const routeColor = isReroute ? '#fbbf24' : '#38bdf8';
        let blendFromPos = null;

        if (!visual) {
            const routeLayer = L.polyline(waypoints, {
                color: routeColor,
                weight: 6,
                opacity: 1,
                dashArray: '10, 6',
                className: 'animated-route',
                lineCap: 'round',
                lineJoin: 'round'
            }).addTo(map);

            const lookPt = getPointAtDistance(metrics, Math.min(35, metrics.totalDistMeters));
            const initialHeading = computeBearing(waypoints[0][0], waypoints[0][1], lookPt.lat, lookPt.lng);
            const vehicleMarker = L.marker(waypoints[0], {
                icon: createAmbulanceIcon(initialHeading),
                zIndexOffset: 1000
            })
            .bindTooltip(`${acceptedBy.name} → ${requester.name} (${units}u ${bloodType})`, {
                permanent: true,
                direction: 'top',
                offset: [0, -30],
                className: 'ambulance-tooltip'
            })
            .addTo(map);

            const destMarker = L.circleMarker([requester.lat, requester.lng], {
                radius: 12,
                color: '#10b981',
                fillColor: '#10b981',
                fillOpacity: 0.28,
                weight: 2.5
            }).bindTooltip(`Destination: ${requester.name}`, { direction: 'bottom' }).addTo(map);

            visual = {
                requestId,
                routeLayer,
                vehicleMarker,
                destMarker,
                animFrameId: null,
                heading: initialHeading,
                ghostTimers: []
            };
            dispatches.set(requestId, visual);

            frameRouteRespectfully(routeLayer.getBounds(), false);
        } else {
            // Smoothly fade out outgoing route via scoped ghost polyline
            const oldLatLngs = visual.routeLayer.getLatLngs();
            if (oldLatLngs && oldLatLngs.length >= 2) {
                const ghost = L.polyline(oldLatLngs, {
                    color: visual.routeLayer.options.color || '#38bdf8',
                    weight: 6,
                    opacity: 0.85,
                    strokeOpacity: 0.85,
                    dashArray: '10, 6',
                    className: 'route-ghost-fade',
                    lineCap: 'round',
                    lineJoin: 'round'
                }).addTo(map);
                requestAnimationFrame(() => {
                    ghost.setStyle({ opacity: 0, strokeOpacity: 0 });
                });
                const tId = setTimeout(() => {
                    if (map.hasLayer(ghost)) map.removeLayer(ghost);
                }, 450);
                visual.ghostTimers.push(tId);
            }

            // Capture current marker position for smooth 250ms blend onto new route
            const curLatLng = visual.vehicleMarker.getLatLng();
            if (curLatLng) {
                blendFromPos = { lat: curLatLng.lat, lng: curLatLng.lng };
            }

            visual.routeLayer.setStyle({ color: '#fbbf24' });
            visual.routeLayer.setLatLngs(waypoints);
            visual.routeLayer.redraw();
            visual.routeLayer.bringToFront();
            visual.vehicleMarker.setTooltipContent(`REROUTED: ${acceptedBy.name} → ${requester.name} (${units}u ${bloodType})`);

            frameRouteRespectfully(visual.routeLayer.getBounds(), true);
        }

        const dur = durationMs || 30000;
        const clampedElapsed = Math.min(dur, Math.max(0, elapsedMs || 0));
        const localStartPerf = performance.now() - clampedElapsed;
        const blendDurationMs = 250;
        let prevFrameTs = performance.now();
        let lastTrailUpdatePerf = 0;

        function step(nowPerf) {
            const dt = Math.min((nowPerf - prevFrameTs) / 1000, 0.1);
            prevFrameTs = nowPerf;

            const elapsed = Math.max(0, nowPerf - localStartPerf);
            const rawProgress = Math.min(1, elapsed / dur);
            const targetDist = rawProgress * metrics.totalDistMeters;

            const curPt = getPointAtDistance(metrics, targetDist);
            let lat = curPt.lat;
            let lng = curPt.lng;

            // Smooth 250ms blend from outgoing marker position on reroute
            if (blendFromPos && elapsed < blendDurationMs) {
                const b = elapsed / blendDurationMs;
                const easeB = 1 - Math.pow(1 - b, 2);
                lat = lerp(blendFromPos.lat, curPt.lat, easeB);
                lng = lerp(blendFromPos.lng, curPt.lng, easeB);
            }

            // 35-meter look-ahead point along cumulative distance to avoid micro-segment jitter
            const lookAheadDist = Math.min(metrics.totalDistMeters, targetDist + 35);
            const lookPt = getPointAtDistance(metrics, lookAheadDist);
            if (Math.hypot(lookPt.lat - lat, lookPt.lng - lng) >= 1e-6) {
                const targetHeading = computeBearing(lat, lng, lookPt.lat, lookPt.lng);
                const delta = ((targetHeading - visual.heading + 540) % 360) - 180;
                const alpha = 1 - Math.exp(-8 * dt);
                visual.heading = (visual.heading + delta * alpha + 360) % 360;
            }

            visual.vehicleMarker.setLatLng([lat, lng]);

            // Throttle trail polyline trimming to ~20fps while keeping marker at 60fps
            if (nowPerf - lastTrailUpdatePerf >= 50 || rawProgress >= 1) {
                lastTrailUpdatePerf = nowPerf;
                visual.routeLayer.setLatLngs([[lat, lng], ...waypoints.slice(curPt.segIdx + 1)]);
            }

            const el = visual.vehicleMarker.getElement();
            if (el) {
                const inner = el.querySelector('.ambulance-3d-container');
                if (inner) inner.style.transform = `rotate(${visual.heading}deg)`;
            }

            if (rawProgress < 1) {
                visual.animFrameId = requestAnimationFrame(step);
            } else {
                visual.animFrameId = null;
                visual.routeLayer.setLatLngs([]);
            }
        }

        visual.animFrameId = requestAnimationFrame(step);
    }

    function completeDispatchVisual(payload) {
        const visual = dispatches.get(payload.requestId);
        if (visual) {
            if (visual.animFrameId) cancelAnimationFrame(visual.animFrameId);
            if (visual.ghostTimers) visual.ghostTimers.forEach(t => clearTimeout(t));
            if (visual.routeLayer) map.removeLayer(visual.routeLayer);
            if (visual.vehicleMarker) {
                visual.vehicleMarker.setTooltipContent(`Delivered ${payload.units}u ${payload.bloodType} — ${payload.acceptedBy.name}`);
            }
            // Keep the delivered ambulance & destination pin visible for 12s before clearing
            setTimeout(() => {
                if (visual.vehicleMarker && map.hasLayer(visual.vehicleMarker)) map.removeLayer(visual.vehicleMarker);
                if (visual.destMarker && map.hasLayer(visual.destMarker)) map.removeLayer(visual.destMarker);
            }, 12000);
            dispatches.delete(payload.requestId);
        }
        updateTimeline('arrived');
        if (elements.timelineTitle && payload.acceptedBy && payload.requester) {
            elements.timelineTitle.textContent = `Delivered: ${payload.acceptedBy.name} → ${payload.requester.name}`;
        }
        if (elements.timelineEta) elements.timelineEta.textContent = 'ETA: Arrived';
    }

    // ── Leaflet Map & Markers ──
    function initMap() {
        map = L.map('map', {
            zoomControl: false,
            attributionControl: false,
            renderer: L.svg({ padding: 1.0 })
        }).setView([20.5, 76.5], 5);
        map.on('dragstart zoomstart', () => {
            lastUserMapInteraction = Date.now();
        });

        L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
            attribution: '&copy; OpenStreetMap contributors',
            maxZoom: 19
        }).addTo(map);
    }

    function plotMarkers() {
        bloodBankMarkers.forEach(m => map.removeLayer(m));
        hospitalMarkers.forEach(m => map.removeLayer(m));
        bloodBankMarkers.clear();
        hospitalMarkers.clear();

        const createIcon = (color, svgPath, extraClass = '') => L.divIcon({
            className: 'custom-map-marker ' + extraClass,
            html: `<div style="background-color: ${color}; width: 28px; height: 28px; border-radius: 50%; display: flex; align-items: center; justify-content: center; box-shadow: 0 0 12px ${color}aa; border: 2px solid white;">
                     <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">${svgPath}</svg>
                   </div>`,
            iconSize: [28, 28],
            iconAnchor: [14, 14]
        });

        const bankIcon = createIcon('#ef4444', '<path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"></path>', 'pumping-heart');
        const hospitalIcon = createIcon('#3b82f6', '<path d="M3 21h18M5 21V7l8-4 8 4v14M9 11h6M12 8v6"></path>');

        bloodBanks.forEach(bank => {
            const marker = L.marker([bank.lat, bank.lng], { icon: bankIcon })
                .bindPopup(buildFacilityPopup(bank))
                .addTo(map);
            bloodBankMarkers.set(bank.id, marker);
        });

        hospitals.forEach(hosp => {
            const marker = L.marker([hosp.lat, hosp.lng], { icon: hospitalIcon })
                .bindPopup(buildFacilityPopup(hosp))
                .addTo(map);
            hospitalMarkers.set(hosp.id, marker);
        });
    }

    function buildFacilityPopup(fac) {
        const owner = ownership[fac.id];
        const status = owner ? `Operator (${owner.displayName})` : 'Automated Dispatch';
        return `<b>${fac.name}</b><br>${fac.city}<br>Mode: <b>${status}</b><br>O+ Stock: ${(fac.inventory && fac.inventory['O+']) || 0}u`;
    }

    function refreshMarkerPopups() {
        bloodBanks.forEach(b => {
            const m = bloodBankMarkers.get(b.id);
            if (m) m.setPopupContent(buildFacilityPopup(b));
        });
        hospitals.forEach(h => {
            const m = hospitalMarkers.get(h.id);
            if (m) m.setPopupContent(buildFacilityPopup(h));
        });
    }

    // ── Database Modal Viewer ──
    function initDatabaseModal() {
        const openBtn = document.getElementById('open-db-modal');
        const closeBtn = document.getElementById('close-db-modal');
        const overlay = document.getElementById('db-modal-overlay');
        const tabBB = document.getElementById('tab-btn-bb');
        const tabHosp = document.getElementById('tab-btn-hosp');
        if (!openBtn || !overlay) return;

        let activeTab = 'bb';
        openBtn.addEventListener('click', () => {
            overlay.style.display = 'flex';
            renderDatabaseTable(activeTab);
        });
        if (closeBtn) closeBtn.addEventListener('click', () => { overlay.style.display = 'none'; });
        overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.style.display = 'none'; });

        if (tabBB && tabHosp) {
            tabBB.addEventListener('click', () => {
                tabBB.classList.add('active');
                tabHosp.classList.remove('active');
                activeTab = 'bb';
                renderDatabaseTable('bb');
            });
            tabHosp.addEventListener('click', () => {
                tabHosp.classList.add('active');
                tabBB.classList.remove('active');
                activeTab = 'hosp';
                renderDatabaseTable('hosp');
            });
        }
    }

    function renderDatabaseTable(tab) {
        const container = document.getElementById('db-modal-content');
        if (!container) return;
        const list = tab === 'bb' ? bloodBanks : hospitals;

        let html = `
            <table style="width:100%; border-collapse:collapse; font-size:0.8rem; color:#cbd5e1; font-family:'Inter',sans-serif;">
                <thead>
                    <tr style="background:rgba(15,23,42,0.8); border-bottom:1px solid rgba(255,255,255,0.1); text-align:left; color:#94a3b8; font-size:0.7rem; text-transform:uppercase; letter-spacing:1px;">
                        <th style="padding:10px;">ID</th>
                        <th style="padding:10px;">Name</th>
                        <th style="padding:10px;">City</th>
                        <th style="padding:10px;">Controller</th>
                        <th style="padding:10px;">O+</th>
                        <th style="padding:10px;">A+</th>
                        <th style="padding:10px;">B+</th>
                        <th style="padding:10px;">O-</th>
                    </tr>
                </thead>
                <tbody>
        `;
        list.forEach((item, idx) => {
            const inv = item.inventory || {};
            const owner = ownership[item.id];
            const ctrl = owner
                ? `<span style="color:#34d399;font-weight:700;">Operator (${owner.displayName})</span>`
                : `<span style="color:#60a5fa;">Auto</span>`;
            const bg = idx % 2 === 0 ? 'rgba(255,255,255,0.02)' : 'transparent';
            html += `
                <tr style="border-bottom:1px solid rgba(255,255,255,0.05); background:${bg};">
                    <td style="padding:9px 10px; font-weight:600;">${item.id}</td>
                    <td style="padding:9px 10px; font-weight:600; color:#f8fafc;">${item.name}</td>
                    <td style="padding:9px 10px;">${item.city}</td>
                    <td style="padding:9px 10px;">${ctrl}</td>
                    <td style="padding:9px 10px;">${inv['O+'] ?? 0}u</td>
                    <td style="padding:9px 10px;">${inv['A+'] ?? 0}u</td>
                    <td style="padding:9px 10px;">${inv['B+'] ?? 0}u</td>
                    <td style="padding:9px 10px;">${inv['O-'] ?? 0}u</td>
                </tr>
            `;
        });
        html += `</tbody></table>`;
        container.innerHTML = html;
    }

    // ── Helpers ──
    function createAmbulanceIcon(heading) {
        return L.divIcon({
            className: 'ambulance-3d-marker',
            html: `<div class="ambulance-3d-container" style="transform: rotate(${heading}deg);">
                     <div class="ambulance-3d-shadow"></div>
                     <svg class="ambulance-3d-img" viewBox="0 0 64 96" xmlns="http://www.w3.org/2000/svg">
                       <rect x="12" y="10" width="40" height="76" rx="8" ry="8" fill="#f8fafc" stroke="#94a3b8" stroke-width="1.5"/>
                       <rect x="16" y="10" width="32" height="22" rx="6" ry="6" fill="#e2e8f0"/>
                       <rect x="18" y="12" width="28" height="16" rx="4" ry="4" fill="#475569" opacity="0.7"/>
                       <rect x="12" y="34" width="4" height="50" fill="#ef4444" rx="1"/>
                       <rect x="48" y="34" width="4" height="50" fill="#ef4444" rx="1"/>
                       <rect x="28" y="42" width="8" height="28" rx="2" fill="#dc2626"/>
                       <rect x="20" y="52" width="24" height="8" rx="2" fill="#dc2626"/>
                       <rect x="16" y="8" width="12" height="6" rx="3" fill="#ef4444" class="light-red"/>
                       <rect x="36" y="8" width="12" height="6" rx="3" fill="#3b82f6" class="light-blue"/>
                       <rect x="14" y="82" width="36" height="4" rx="2" fill="#cbd5e1"/>
                       <ellipse cx="14" cy="28" rx="4" ry="6" fill="#1e293b"/>
                       <ellipse cx="50" cy="28" rx="4" ry="6" fill="#1e293b"/>
                       <ellipse cx="14" cy="74" rx="4" ry="6" fill="#1e293b"/>
                       <ellipse cx="50" cy="74" rx="4" ry="6" fill="#1e293b"/>
                     </svg>
                     <div class="ambulance-3d-lights"></div>
                   </div>`,
            iconSize: [56, 56],
            iconAnchor: [28, 28]
        });
    }

    function computeBearing(lat1, lng1, lat2, lng2) {
        const toRad = d => d * Math.PI / 180;
        const toDeg = r => r * 180 / Math.PI;
        const dLng = toRad(lng2 - lng1);
        const y = Math.sin(dLng) * Math.cos(toRad(lat2));
        const x = Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
            Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(dLng);
        return (toDeg(Math.atan2(y, x)) + 360) % 360;
    }

    function angleLerp(current, target, factor) {
        let diff = target - current;
        while (diff > 180) diff -= 360;
        while (diff < -180) diff += 360;
        return current + diff * factor;
    }

    function lerp(a, b, t) {
        return a + (b - a) * t;
    }

    function updateTimeline(activeStepId) {
        const steps = ['received', 'discovered', 'optimized', 'dispatched', 'arrived'];
        const activeIdx = steps.indexOf(activeStepId);
        const fillEl = document.getElementById('timeline-progress-fill');
        if (fillEl && activeIdx >= 0) {
            fillEl.style.width = `${(activeIdx / (steps.length - 1)) * 100}%`;
        }

        let reached = true;
        steps.forEach(id => {
            const el = document.getElementById(`step-${id}`);
            if (!el) return;
            el.classList.remove('completed', 'active', 'pending', 'pulse-blue');
            if (reached) {
                if (id === activeStepId) {
                    el.classList.add('active');
                    reached = false;
                } else {
                    el.classList.add('completed');
                }
            } else {
                el.classList.add('pending');
            }
        });
    }

    function addAgentLog(logData) {
        if (!elements.agentLogFeed) return;
        const colors = {
            RequestAgent: '#8b5cf6',
            DiscoveryAgent: '#14b8a6',
            IntelligenceAgent: '#f59e0b',
            CoordinationAgent: '#ec4899',
            LogisticsAgent: '#3b82f6',
            MonitoringAgent: '#10b981'
        };
        const color = colors[logData.agent] || '#60a5fa';
        const el = document.createElement('div');
        el.className = 'feed-item';
        el.innerHTML = `
            <span class="time">${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
            <span class="agent" style="color: ${color}; font-weight: bold;">[${logData.agent}]</span>
            <span class="msg">${logData.message || JSON.stringify(logData)}</span>
        `;
        elements.agentLogFeed.prepend(el);
        if (elements.agentLogFeed.children.length > 35) {
            elements.agentLogFeed.removeChild(elements.agentLogFeed.lastChild);
        }
    }

    init();
});
