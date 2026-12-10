const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const path = require('path');
const fs = require('fs');

// Load configurations
const configPath = path.join(__dirname, 'config');
const systemConfig = JSON.parse(fs.readFileSync(path.join(configPath, 'system.json'), 'utf8'));
const bloodBanksData = JSON.parse(fs.readFileSync(path.join(configPath, 'bloodBanks.json'), 'utf8'));
const hospitalsData = JSON.parse(fs.readFileSync(path.join(configPath, 'hospitals.json'), 'utf8'));

// Database & AI Engine layers
const database = require('./database.js');
const { OptimizationEngine } = require('./optimization/optimizationEngine.js');
const { AgentOrchestrator } = require('./agents/agentSystem.js');
const { PredictionService } = require('./ml/predictionService.js');
const { MultiplayerCoordinator } = require('./agents/multiplayerCoordinator.js');
const intelligenceRouter = require('./ml/intelligenceRouter.js');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    cors: {
        origin: '*',
        methods: ['GET', 'POST']
    }
});

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '../frontend')));

// ── Initialize the AI Multi-Agent System ──
const orchestrator = new AgentOrchestrator(systemConfig);

const predService = new PredictionService();
orchestrator.agents.intelligence.demandModel = predService.demandModel;
orchestrator.agents.intelligence.shortageModel = predService.shortageModel;
orchestrator.agents.intelligence.etaModel = predService.etaModel;
orchestrator.agents.intelligence.reliabilityModel = predService.reliabilityModel;

const optimizationEngine = new OptimizationEngine({
    ahp: systemConfig.optimization.ahp,
    nsga2: systemConfig.optimization.nsga2,
    routing: systemConfig.routing
});
orchestrator.agents.coordination.engine = optimizationEngine;

// Initialize data
orchestrator.initializeInventory(bloodBanksData, systemConfig.bloodGroups, systemConfig.bloodGroupDistribution);
orchestrator.hospitals = hospitalsData;

// Initialize Multiplayer Hybrid Coordinator
const coordinator = new MultiplayerCoordinator(orchestrator, io, systemConfig);

// Start the autonomous simulation loop
orchestrator.start();

// ── SSE Streams (Legacy compatibility) ──
let sseClients = [];

function broadcastEvent(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    sseClients.forEach(client => {
        try {
            client.res.write(payload);
        } catch (e) {
            // client disconnected
        }
    });
}

orchestrator.eventBus.on('request:validated', data => broadcastEvent('agent_log', { agent: 'RequestAgent', ...data }));
orchestrator.eventBus.on('discovery:complete', data => broadcastEvent('agent_log', { agent: 'DiscoveryAgent', ...data }));
orchestrator.eventBus.on('intelligence:analyzed', data => broadcastEvent('agent_log', { agent: 'IntelligenceAgent', ...data }));
orchestrator.eventBus.on('coordination:optimized', data => broadcastEvent('agent_log', { agent: 'CoordinationAgent', ...data }));
orchestrator.eventBus.on('logistics:dispatched', data => broadcastEvent('agent_log', { agent: 'LogisticsAgent', ...data }));
orchestrator.eventBus.on('monitoring:tracking', data => broadcastEvent('agent_log', { agent: 'MonitoringAgent', ...data }));
orchestrator.eventBus.on('logistics:arrived', data => broadcastEvent('agent_log', { agent: 'LogisticsAgent', ...data }));

// Broadcast metrics periodically
setInterval(() => {
    const metrics = coordinator._getMetricsPayload();
    broadcastEvent('metrics_update', metrics);
    io.emit('metrics:update', metrics);
    broadcastEvent('agent_status', orchestrator.getAgentStatuses());

    const activeDeliveries = Array.from(orchestrator.agents.logistics.activeDeliveries.values());
    if (activeDeliveries.length > 0) {
        broadcastEvent('vehicle_positions', activeDeliveries);
    }
}, 8000);

// ── Socket.IO Multiplayer Handlers ──
io.on('connection', (socket) => {
    socket.on('session:join', (payload = {}, ack) => {
        const reg = coordinator.registerSocket(socket.id, payload);
        const state = coordinator.getSessionState(socket.id);
        if (typeof ack === 'function') ack({ ok: true, ...reg, state });
        else socket.emit('session:state', state);
    });

    socket.on('facility:claim', ({ facilityId, displayName } = {}, ack) => {
        const res = coordinator.claimFacility(socket.id, facilityId, displayName);
        if (typeof ack === 'function') ack(res);
    });

    socket.on('facility:release', (ack) => {
        const res = coordinator.releaseFacility(socket.id, true);
        if (typeof ack === 'function') ack(res);
    });

    socket.on('request:submit', async (payload = {}, ack) => {
        try {
            const player = coordinator.sockets.get(socket.id);
            if (!player || !player.facilityId) {
                const errRes = { ok: false, error: 'Spectators cannot submit requests. Claim a facility first.' };
                if (typeof ack === 'function') ack(errRes);
                return;
            }
            const result = await coordinator.submitRequest({
                requesterId: player.facilityId,
                bloodType: payload.bloodType,
                units: payload.units,
                condition: payload.condition
            }, socket.id);
            if (typeof ack === 'function') ack({ ok: true, ...result });
        } catch (err) {
            if (typeof ack === 'function') ack({ ok: false, error: err.message });
        }
    });

    socket.on('request:respond', async ({ requestId, action } = {}, ack) => {
        try {
            const player = coordinator.sockets.get(socket.id);
            if (!player || !player.facilityId) {
                const errRes = { ok: false, error: 'No facility claimed.' };
                if (typeof ack === 'function') ack(errRes);
                return;
            }
            const res = await coordinator.handleResponse({
                requestId,
                facilityId: player.facilityId,
                action,
                decisionSource: 'human',
                socketId: socket.id
            });
            if (typeof ack === 'function') ack(res);
        } catch (err) {
            if (typeof ack === 'function') ack({ ok: false, error: err.message });
        }
    });

    socket.on('disconnect', () => {
        coordinator.handleDisconnect(socket.id);
    });
});

// ── API Endpoints ──
app.get('/api/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    sseClients.push({ id: Date.now(), res });

    res.write(`event: connected\ndata: {"status":"connected"}\n\n`);
    res.write(`event: agent_status\ndata: ${JSON.stringify(orchestrator.getAgentStatuses())}\n\n`);

    req.on('close', () => {
        sseClients = sseClients.filter(c => c.res !== res);
    });
});

app.get('/api/config', (req, res) => {
    res.json({ system: systemConfig, bloodBanks: orchestrator.bloodBanks, hospitals: orchestrator.hospitals });
});

app.get('/api/dashboard', (req, res) => {
    res.json(coordinator._getMetricsPayload());
});

app.get('/api/research/metrics', async (req, res) => {
    const metrics = await database.getDecisionMetricsSummary();
    res.json(metrics);
});

app.post('/api/emergency', async (req, res) => {
    try {
        const requesterId = req.body.facilityId || req.body.hospitalId;
        const result = await coordinator.submitRequest({
            requesterId,
            bloodType: req.body.bloodType || 'O+',
            units: req.body.units || 2,
            condition: req.body.condition || 'critical'
        });
        res.json({ success: true, emergencyId: result.requestId, status: result.status });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/intelligence/scenarios', (req, res) => {
    res.json(intelligenceRouter.getScenariosPayload());
});

app.post('/api/intelligence/evaluate', (req, res) => {
    const scenarioId = req.body && req.body.scenarioId;
    const result = intelligenceRouter.evaluateScenario(scenarioId);
    if (!result) {
        return res.status(400).json({ error: 'Invalid or unknown scenarioId' });
    }
    return res.json(result);
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`[Multi-Agent System] RaktaSetu EOC running on http://localhost:${PORT}`);
    console.log(`[Agents] 6 specialized agents + Socket.IO multiplayer coordinator active.`);
});
