const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');

const dbPath = path.resolve(__dirname, 'blood_bank.db');
let db = null;

try {
    db = new DatabaseSync(dbPath);
    console.log('Connected to the SQLite database.');
    initDatabase();
} catch (err) {
    console.error('Error opening database:', err.message);
}

function initDatabase() {
    db.exec(`
        CREATE TABLE IF NOT EXISTS blood_banks (
            id TEXT PRIMARY KEY,
            name TEXT,
            city TEXT,
            state TEXT,
            lat REAL,
            lng REAL,
            type TEXT,
            capacity INTEGER,
            status TEXT DEFAULT 'operational'
        );

        CREATE TABLE IF NOT EXISTS inventory (
            bank_id TEXT,
            blood_group TEXT,
            units INTEGER,
            capacity INTEGER,
            last_updated DATETIME DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (bank_id, blood_group)
        );

        CREATE TABLE IF NOT EXISTS hospitals (
            id TEXT PRIMARY KEY,
            name TEXT,
            city TEXT,
            lat REAL,
            lng REAL
        );

        CREATE TABLE IF NOT EXISTS emergencies (
            id TEXT PRIMARY KEY,
            hospital_id TEXT,
            blood_group TEXT,
            units INTEGER,
            condition TEXT,
            status TEXT DEFAULT 'pending',
            urgency_score REAL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS decision_metrics (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            request_id TEXT,
            facility_id TEXT,
            facility_type TEXT,
            action TEXT,
            decision_source TEXT,
            decision_latency_ms INTEGER,
            eta_min REAL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
    `);

    checkAndSeedData();
}

function checkAndSeedData() {
    try {
        const row = db.prepare('SELECT COUNT(*) AS count FROM blood_banks').get();
        if (!row || row.count === 0) {
            console.log('Seeding initial data...');
            seedData();
        } else {
            console.log('Database already seeded.');
        }
    } catch (err) {
        console.error('[SQLite] checkAndSeedData error:', err.message);
    }
}

function seedData() {
    let bloodBanksData = [];
    let hospitalsData = [];

    try {
        bloodBanksData = JSON.parse(fs.readFileSync(path.join(__dirname, 'config', 'bloodBanks.json'), 'utf8'));
        hospitalsData = JSON.parse(fs.readFileSync(path.join(__dirname, 'config', 'hospitals.json'), 'utf8'));
    } catch (e) {
        console.error('Failed to load JSON config for SQLite seeding:', e);
    }

    const insertBB = db.prepare(`INSERT OR REPLACE INTO blood_banks (id, name, city, state, type, lat, lng, capacity) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const insertInv = db.prepare(`INSERT OR REPLACE INTO inventory (bank_id, blood_group, units, capacity) VALUES (?, ?, ?, ?)`);
    const insertHosp = db.prepare(`INSERT OR REPLACE INTO hospitals (id, name, city, lat, lng) VALUES (?, ?, ?, ?, ?)`);
    const bloodGroups = ['A+', 'A-', 'B+', 'B-', 'O+', 'O-', 'AB+', 'AB-'];

    db.exec('BEGIN');
    try {
        bloodBanksData.forEach(b => {
            insertBB.run(b.id, b.name, b.city, b.state || '', b.type || 'Government', b.lat, b.lng, b.capacity || 400);
            bloodGroups.forEach(bg => {
                const units = Math.floor(Math.random() * 35) + 5;
                const cap = Math.floor((b.capacity || 400) / 8);
                insertInv.run(b.id, bg, units, cap);
            });
        });

        hospitalsData.forEach(h => {
            insertHosp.run(h.id, h.name, h.city, h.lat, h.lng);
            bloodGroups.forEach(bg => {
                const units = Math.floor(Math.random() * 15) + 3;
                insertInv.run(h.id, bg, units, 30);
            });
        });

        db.exec('COMMIT');
        console.log(`[SQLite Database] Seeded ${bloodBanksData.length} blood banks and ${hospitalsData.length} hospitals successfully.`);
    } catch (err) {
        db.exec('ROLLBACK');
        console.error('[SQLite] seedData error:', err.message);
    }
}

function recordEmergency({ id, hospitalId, bloodGroup, units, condition, status = 'active', urgencyScore = 50 }) {
    try {
        if (!db) return Promise.resolve();
        db.prepare(`INSERT OR REPLACE INTO emergencies (id, hospital_id, blood_group, units, condition, status, urgency_score) VALUES (?, ?, ?, ?, ?, ?, ?)`)
            .run(id, hospitalId, bloodGroup, units, condition, status, urgencyScore);
    } catch (err) {
        console.error('[SQLite] recordEmergency error:', err.message);
    }
    return Promise.resolve();
}

function updateEmergencyStatus(id, status) {
    try {
        if (!db) return Promise.resolve();
        db.prepare(`UPDATE emergencies SET status = ? WHERE id = ?`).run(status, id);
    } catch (err) {
        console.error('[SQLite] updateEmergencyStatus error:', err.message);
    }
    return Promise.resolve();
}

function setFacilityInventoryUnits(facilityId, bloodGroup, units, capacity = 50) {
    try {
        if (!db) return Promise.resolve();
        db.prepare(`INSERT OR REPLACE INTO inventory (bank_id, blood_group, units, capacity, last_updated) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)`)
            .run(facilityId, bloodGroup, Math.max(0, units), capacity);
    } catch (err) {
        console.error('[SQLite] setFacilityInventoryUnits error:', err.message);
    }
    return Promise.resolve();
}

function recordDecisionMetric({ requestId, facilityId, facilityType, action, decisionSource, decisionLatencyMs, etaMin = null }) {
    try {
        if (!db) return Promise.resolve();
        db.prepare(`INSERT INTO decision_metrics (request_id, facility_id, facility_type, action, decision_source, decision_latency_ms, eta_min) VALUES (?, ?, ?, ?, ?, ?, ?)`)
            .run(requestId, facilityId, facilityType, action, decisionSource, Math.round(decisionLatencyMs || 0), etaMin);
    } catch (err) {
        console.error('[SQLite] recordDecisionMetric error:', err.message);
    }
    return Promise.resolve();
}

function getDecisionMetricsSummary() {
    try {
        if (!db) return Promise.resolve({ summary: [], recent: [] });
        const summary = db.prepare(`
            SELECT decision_source, action, COUNT(*) AS count, AVG(decision_latency_ms) AS avg_latency_ms
            FROM decision_metrics
            GROUP BY decision_source, action
        `).all();
        const recent = db.prepare(`
            SELECT request_id, facility_id, facility_type, action, decision_source, decision_latency_ms, eta_min, created_at
            FROM decision_metrics
            ORDER BY id DESC
            LIMIT 25
        `).all();
        return Promise.resolve({ summary, recent });
    } catch (err) {
        console.error('[SQLite] getDecisionMetricsSummary error:', err.message);
        return Promise.resolve({ summary: [], recent: [] });
    }
}

module.exports = {
    db,
    recordEmergency,
    updateEmergencyStatus,
    setFacilityInventoryUnits,
    recordDecisionMetric,
    getDecisionMetricsSummary
};
