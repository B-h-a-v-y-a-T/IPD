// ============================================================================
// RaktaSetu v2 — Minimal Single-Screen Agent 3 Model Selector Controller
// Zero Socket.IO connections; purely drives scenario dropdown, 1->5 light-up
// visual, dynamic SVG path alignment, and WHY explainability card.
// ============================================================================

(function () {
    'use strict';

    const MODEL_ORDER = ['SBA', 'LightGBM', 'TFT', 'PatchTST', 'N-HiTS'];

    let scenarios = [];
    let latestRequestId = 0;
    let currentAbortController = null;
    let pulseTimer = null;
    let highlightTimer = null;

    const el = {};

    document.addEventListener('DOMContentLoaded', async () => {
        cacheElements();
        bindEvents();
        alignSvgPaths();
        await loadScenarios();
    });

    function cacheElements() {
        el.select = document.getElementById('scenario-select');
        el.summary = document.getElementById('scenario-summary');
        el.routerBox = document.getElementById('router-box');
        el.regionPill = document.getElementById('router-region-pill');
        el.diagChips = document.getElementById('diag-chips');
        el.svgWrap = document.getElementById('routing-svg-wrap');
        el.svg = document.getElementById('routing-svg');
        el.whyTitle = document.getElementById('why-title');
        el.whyBadge = document.getElementById('why-badge');
        el.whyRule = document.getElementById('why-rule');
        el.whyFits = document.getElementById('why-fits');
        el.whyEvidence = document.getElementById('why-evidence');
    }

    function bindEvents() {
        if (el.select) {
            el.select.addEventListener('change', (e) => {
                evaluateScenario(e.target.value);
            });
        }

        if (typeof ResizeObserver === 'function' && el.svgWrap) {
            const ro = new ResizeObserver(() => alignSvgPaths());
            ro.observe(el.svgWrap);
        }
        window.addEventListener('resize', alignSvgPaths);
    }

    function alignSvgPaths() {
        if (!el.svgWrap || !el.svg || !el.routerBox) return;
        const wrapRect = el.svgWrap.getBoundingClientRect();
        if (wrapRect.width <= 0 || wrapRect.height <= 0) return;

        el.svg.setAttribute('viewBox', `0 0 ${wrapRect.width} ${wrapRect.height}`);
        const routerRect = el.routerBox.getBoundingClientRect();
        const startX = (routerRect.left + routerRect.width / 2) - wrapRect.left;
        const h = wrapRect.height;

        MODEL_ORDER.forEach(modelName => {
            const card = document.getElementById(`card-${modelName}`);
            const path = document.getElementById(`line-${modelName}`);
            if (!card || !path) return;

            const cardRect = card.getBoundingClientRect();
            const endX = (cardRect.left + cardRect.width / 2) - wrapRect.left;
            const c1y = h * 0.5;
            path.setAttribute('d', `M ${startX.toFixed(1)} 0 C ${startX.toFixed(1)} ${c1y.toFixed(1)}, ${endX.toFixed(1)} ${c1y.toFixed(1)}, ${endX.toFixed(1)} ${h.toFixed(1)}`);
        });
    }

    async function loadScenarios() {
        const res = await fetch('/api/intelligence/scenarios');
        const data = await res.json();
        scenarios = data.scenarios || [];

        if (!el.select || scenarios.length === 0) return;
        el.select.innerHTML = scenarios
            .map(s => `<option value="${s.id}">${s.name}</option>`)
            .join('');

        await evaluateScenario(scenarios[0].id);
    }

    function clearPriorTimers() {
        if (pulseTimer) {
            clearTimeout(pulseTimer);
            pulseTimer = null;
        }
        if (highlightTimer) {
            clearTimeout(highlightTimer);
            highlightTimer = null;
        }
    }

    async function evaluateScenario(scenarioId) {
        latestRequestId += 1;
        const reqId = latestRequestId;

        if (currentAbortController) {
            currentAbortController.abort();
        }
        currentAbortController = new AbortController();
        clearPriorTimers();

        try {
            const res = await fetch('/api/intelligence/evaluate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ scenarioId }),
                signal: currentAbortController.signal
            });
            if (!res.ok) return;
            const payload = await res.json();
            if (reqId !== latestRequestId) return;

            renderDecision(payload);
        } catch (err) {
            if (err && err.name === 'AbortError') return;
        }
    }

    function renderDecision(payload) {
        const { scenario, diagnostics, selectedModel, region, explanation } = payload;

        // Summary line
        if (el.summary) el.summary.textContent = scenario.summary;

        // Main Router Box chips (conditionally add Cal-WQL LGB / TFT for R2)
        if (el.regionPill) {
            el.regionPill.textContent = region === 'Guard' ? 'Layer 1 Guard' : `Region ${region}`;
        }
        if (el.diagChips) {
            let chipsHtml = `
                <span class="diag-chip">n_train: <strong>${diagnostics.n_train}</strong></span>
                <span class="diag-chip">ADI: <strong>${Number(diagnostics.adi).toFixed(2)}</strong></span>
                <span class="diag-chip">CV&sup2;: <strong>${Number(diagnostics.cv2).toFixed(2)}</strong></span>
                <span class="diag-chip">H_s: <strong>${Number(diagnostics.hs).toFixed(2)}</strong></span>
                <span class="diag-chip">d_z: <strong>${diagnostics.d_z}</strong></span>
            `;
            if (region === 'R2' && Number.isFinite(diagnostics.cal_wql_lgb) && Number.isFinite(diagnostics.cal_wql_tft)) {
                chipsHtml += `
                    <span class="diag-chip arb-chip">Cal-WQL LGB: <strong>${diagnostics.cal_wql_lgb.toFixed(4)}</strong></span>
                    <span class="diag-chip arb-chip">Cal-WQL TFT: <strong>${diagnostics.cal_wql_tft.toFixed(4)}</strong></span>
                `;
            }
            el.diagChips.innerHTML = chipsHtml;
        }

        // Reset light-up state before pulsing
        if (el.routerBox) el.routerBox.classList.remove('pulsing');
        MODEL_ORDER.forEach(m => {
            const card = document.getElementById(`card-${m}`);
            const line = document.getElementById(`line-${m}`);
            if (card) card.classList.remove('selected');
            if (line) line.classList.remove('active');
        });

        // Update WHY explainability box
        if (el.whyTitle) el.whyTitle.textContent = `Why ${selectedModel} Was Selected`;
        if (el.whyBadge) {
            el.whyBadge.textContent = explanation.badge;
            el.whyBadge.classList.toggle('sim', explanation.badge !== 'Verified 5-Seed Benchmark');
        }
        if (el.whyRule) el.whyRule.textContent = explanation.triggeredRule;
        if (el.whyFits) el.whyFits.textContent = explanation.whyModelFits;
        if (el.whyEvidence) {
            el.whyEvidence.innerHTML = (explanation.keyEvidence || [])
                .map(item => `<li>${item}</li>`)
                .join('');
        }

        // Re-align SVG anchor lines after conditional R2 chips possibly alter router box height
        alignSvgPaths();

        // Respect prefers-reduced-motion
        const reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (reducedMotion) {
            activateWinner(selectedModel);
            return;
        }

        // Pulse router box (~200ms) -> illuminate winning line + model card
        if (el.routerBox) {
            void el.routerBox.offsetWidth;
            el.routerBox.classList.add('pulsing');
        }
        pulseTimer = setTimeout(() => {
            if (el.routerBox) el.routerBox.classList.remove('pulsing');
        }, 200);

        highlightTimer = setTimeout(() => {
            activateWinner(selectedModel);
        }, 180);
    }

    function activateWinner(selectedModel) {
        const winLine = document.getElementById(`line-${selectedModel}`);
        const winCard = document.getElementById(`card-${selectedModel}`);
        if (winLine) {
            winLine.classList.remove('active');
            void winLine.getBoundingClientRect();
            winLine.classList.add('active');
        }
        if (winCard) {
            winCard.classList.add('selected');
        }
    }
})();
