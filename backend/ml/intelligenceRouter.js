// ============================================================================
// RaktaSetu — Agent 3 (Intelligence Agent) Sample-Guarded MECE Regime Gate
// Pure causal model selection across 5 candidate architectures:
//   SBA | LightGBM | TFT | PatchTST | N-HiTS
// ============================================================================

const TAU_ADI = 1.32;
const TAU_CV2 = 0.49;
const TAU_H = 0.40;
const N_MIN = 200;

/**
 * Exact Sample-Guarded 16-State MECE Regime Gate + Layer-3 Cal-WQL Arbitrator.
 */
function selectBestModel(params = {}) {
    const { n_train, adi, cv2, hs, d_z, cal_wql_lgb, cal_wql_tft } = params;

    // Layer 1: Sample-Size Guard
    if (n_train < N_MIN) {
        return (cv2 >= TAU_CV2 && d_z >= 1)
            ? { region: 'Guard', model: 'LightGBM' }
            : { region: 'Guard', model: 'SBA' };
    }

    // Layer 2: 16-State MECE Partition (n_train >= 200)
    if (adi >= TAU_ADI && (cv2 < TAU_CV2 || d_z === 0)) {
        return { region: 'R1', model: 'SBA' };
    }
    if (cv2 >= TAU_CV2 && d_z >= 1) {
        // Layer 3: Calibration-Split WQL Arbitrator (guarded against undefined/NaN)
        const lgbWql = Number.isFinite(cal_wql_lgb) ? cal_wql_lgb : 0.5;
        const tftWql = Number.isFinite(cal_wql_tft) ? cal_wql_tft : 0.5;
        const model = lgbWql <= tftWql ? 'LightGBM' : 'TFT';
        return { region: 'R2', model };
    }
    if (adi < TAU_ADI && hs < TAU_H) {
        return { region: 'R3', model: 'PatchTST' };
    }
    return { region: 'R4', model: 'N-HiTS' };
}

const SCENARIOS = [
    {
        id: 'exp_a_tema',
        name: 'Regional Hospital — Monthly Blood Demand (Exp. A: Tema Hospital)',
        summary: '52 months of monthly hospital totals (~45–80 units/month, steady baseline).',
        badge: 'Verified 5-Seed Benchmark',
        diagnostics: { n_train: 52, adi: 1.000, cv2: 0.161, hs: 0.880, d_z: 4 },
        triggeredRule: 'Small-Data Guard: n_train = 52 < 200',
        whyModelFits: '52 monthly points are too few for large neural networks, which severely overfit. The Small-Data Guard picks SBA instead.',
        keyEvidence: [
            'WQL: 0.087 vs. N-HiTS 0.296 (70.6% lower error)',
            'CRPS: 27.449 on 5-seed benchmark',
            'Statistical estimator (no TreeSHAP used on SBA)'
        ]
    },
    {
        id: 'exp_b_platelets',
        name: 'Metro Trauma Center — Daily Platelet Surge (Exp. B: 5-Day Expiry)',
        summary: '2,404 days of daily platelet demand preserving Tema totals, with sharp weekday surges.',
        badge: 'Verified 5-Seed Benchmark',
        diagnostics: { n_train: 2404, adi: 1.000, cv2: 1.724, hs: 0.858, d_z: 4, cal_wql_lgb: 0.5332, cal_wql_tft: 0.5793 },
        triggeredRule: 'Volatile + Covariates (R2) -> Cal-WQL Check: 0.5332 <= 0.5793',
        whyModelFits: 'Daily surgical swings with weekday patterns trigger Region R2. Held-out validation picks LightGBM over TFT without peeking at test data.',
        keyEvidence: [
            '21.2% lower cost (1,922.30 vs. TFT 2,438.78)',
            '11.13 pp less waste (26.40% vs. 37.53%), 95.81% fill rate',
            'Top TreeSHAP drivers: dow_sin (44.9%), dow_cos (17.7%), month_sin (6.8%)'
        ]
    },
    {
        id: 'rare_ab_neg',
        name: 'Rare AB- Blood — Sporadic Orders Weeks Apart',
        summary: '2–4 units requested every few weeks with many zero-demand days.',
        badge: 'Regime Simulation',
        diagnostics: { n_train: 420, adi: 2.45, cv2: 0.31, hs: 0.72, d_z: 0 },
        triggeredRule: 'Intermittent Demand (R1): ADI = 2.45 >= 1.32 & d_z = 0',
        whyModelFits: 'Mostly-zero demand with weeks between orders trips up continuous neural models. SBA handles empty days and order size separately.',
        keyEvidence: [
            'Average gap between orders: ADI = 2.45 (>= 1.32)',
            'Low size variation (CV² = 0.31) and no calendar drivers',
            'Built for sparse, infrequent blood requests'
        ]
    },
    {
        id: 'new_trauma_clinic',
        name: 'New Trauma Clinic — Weekend Accident Spikes (Short History)',
        summary: 'Only 140 days of history with sharp weekend spikes tied to calendar days.',
        badge: 'Regime Simulation',
        diagnostics: { n_train: 140, adi: 1.12, cv2: 0.86, hs: 0.76, d_z: 4 },
        triggeredRule: 'Small-Data Guard: n_train = 140 < 200 & (CV² = 0.86 >= 0.49, d_z = 4)',
        whyModelFits: 'History is too short for deep networks, while weekend spikes follow calendar signals. Guard routing picks LightGBM over SBA.',
        keyEvidence: [
            'Short history blocked from deep models (140 < 200)',
            'High volatility (CV² = 0.86) with 4 calendar covariates',
            'Tree splits capture weekend surges on small datasets'
        ]
    },
    {
        id: 'monsoon_holiday_surge',
        name: 'Citywide Monsoon & Holiday Surge — Multi-Hospital Demand',
        summary: '1,800 days of volatile city demand shaped by holidays, monsoon, and weekday shifts.',
        badge: 'Regime Simulation',
        diagnostics: { n_train: 1800, adi: 1.05, cv2: 1.40, hs: 0.78, d_z: 4, cal_wql_lgb: 0.6120, cal_wql_tft: 0.5210 },
        triggeredRule: 'Volatile + Covariates (R2) -> Cal-WQL Check: 0.5210 < 0.6120',
        whyModelFits: 'Complex multi-hospital surges trigger R2, and held-out validation picks TFT over LightGBM because attention better tracks interacting drivers.',
        keyEvidence: [
            'Validation WQL: TFT (0.5210) beats LightGBM (0.6120)',
            'High volatility (CV² = 1.40) with 4 known-future covariates',
            'Attention layers model overlapping seasonal and holiday shifts'
        ]
    },
    {
        id: 'dialysis_clinic',
        name: 'Dialysis & Thalassemia Clinic — Repeating Weekly Schedule',
        summary: '900 days of steady Mon/Wed/Fri bookings with predictable weekly cycles.',
        badge: 'Regime Simulation',
        diagnostics: { n_train: 900, adi: 1.00, cv2: 0.18, hs: 0.22, d_z: 4 },
        triggeredRule: 'Periodic Continuous (R3): ADI = 1.00 < 1.32 & Entropy H_s = 0.22 < 0.40',
        whyModelFits: 'Daily continuous demand with a clean repeating weekly pattern fits PatchTST, whose subseries patches lock onto stable cycles.',
        keyEvidence: [
            'Low Spectral Entropy H_s = 0.22 (< 0.40 = strong cycle)',
            'Continuous orders (ADI = 1.00) with steady batch size (CV² = 0.18)',
            'Lightweight ~65–70K parameter Transformer'
        ]
    },
    {
        id: 'regional_broadband_bank',
        name: 'Regional Blood Bank — Irregular Daily Demand Across 30+ Clinics',
        summary: '1,200 days of continuous daily orders with mixed noise and no repeating cycle.',
        badge: 'Regime Simulation',
        diagnostics: { n_train: 1200, adi: 1.00, cv2: 0.24, hs: 0.84, d_z: 2 },
        triggeredRule: 'Broadband Fallback (R4): n_train = 1200 >= 200 & H_s = 0.84 >= 0.40',
        whyModelFits: 'Large history clears the Small-Data Guard, and non-repeating daily noise favors N-HiTS multi-scale hierarchical forecasting.',
        keyEvidence: [
            'High Spectral Entropy H_s = 0.84 (>= 0.40 = irregular broadband)',
            'Large history (n_train = 1200 >= 200) prevents overfitting',
            'Multi-rate basis pooling tracks non-periodic daily demand'
        ]
    }
];

function getScenariosPayload() {
    return {
        scenarios: SCENARIOS.map(s => ({
            id: s.id,
            name: s.name,
            summary: s.summary,
            badge: s.badge,
            diagnostics: s.diagnostics
        }))
    };
}

function evaluateScenario(scenarioId) {
    if (typeof scenarioId !== 'string' || !scenarioId.trim()) return null;
    const scenario = SCENARIOS.find(s => s.id === scenarioId);
    if (!scenario) return null;

    const { region, model } = selectBestModel(scenario.diagnostics);
    return {
        scenario: {
            id: scenario.id,
            name: scenario.name,
            summary: scenario.summary
        },
        diagnostics: scenario.diagnostics,
        selectedModel: model,
        region,
        explanation: {
            badge: scenario.badge,
            triggeredRule: scenario.triggeredRule,
            whyModelFits: scenario.whyModelFits,
            keyEvidence: scenario.keyEvidence
        }
    };
}

module.exports = {
    TAU_ADI,
    TAU_CV2,
    TAU_H,
    N_MIN,
    SCENARIOS,
    selectBestModel,
    getScenariosPayload,
    evaluateScenario
};
