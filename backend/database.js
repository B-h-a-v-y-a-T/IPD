const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');

const dbPath = path.resolve(__dirname, 'blood_bank.db');
const db = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('Error opening database:', err.message);
    } else {
        console.log('Connected to the SQLite database.');
        initDatabase();
    }
});

function initDatabase() {
    db.serialize(() => {
        // Create Blood Banks Table
        db.run(`CREATE TABLE IF NOT EXISTS blood_banks (
            id TEXT PRIMARY KEY,
            name TEXT,
            city TEXT,
            state TEXT,
            lat REAL,
            lng REAL,
            type TEXT,
            capacity INTEGER,
            status TEXT DEFAULT 'operational'
        )`);

        // Create Inventory Table (supports both blood banks and hospitals)
        db.run(`CREATE TABLE IF NOT EXISTS inventory (
            bank_id TEXT,
            blood_group TEXT,
            units INTEGER,
            capacity INTEGER,
            last_updated DATETIME DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (bank_id, blood_group)
        )`);

        // Create Hospitals Table
        db.run(`CREATE TABLE IF NOT EXISTS hospitals (
            id TEXT PRIMARY KEY,
            name TEXT,
            city TEXT,
            lat REAL,
            lng REAL
        )`);

        // Create Emergencies Table
        db.run(`CREATE TABLE IF NOT EXISTS emergencies (
            id TEXT PRIMARY KEY,
            hospital_id TEXT,
            blood_group TEXT,
            units INTEGER,
            condition TEXT,
            status TEXT DEFAULT 'pending',
            urgency_score REAL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )`);

        // Create Research Decision Metrics Table
        db.run(`CREATE TABLE IF NOT EXISTS decision_metrics (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            request_id TEXT,
            facility_id TEXT,
            facility_type TEXT,
            action TEXT,
            decision_source TEXT,
            decision_latency_ms INTEGER,
            eta_min REAL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )`);

        checkAndSeedData();
    });
}

function checkAndSeedData() {
    db.get('SELECT COUNT(*) AS count FROM blood_banks', (err, row) => {
        if (err) {
            console.error(err.message);
            return;
        }
        if (!row || row.count === 0) {
            console.log('Seeding initial data...');
            seedData();
        } else {
            console.log('Database already seeded.');
        }
    });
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

    const stmt = db.prepare(`INSERT OR REPLACE INTO blood_banks (id, name, city, state, type, lat, lng, capacity) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    bloodBanksData.forEach(b => {
        stmt.run(b.id, b.name, b.city, b.state || '', b.type || 'Government', b.lat, b.lng, b.capacity || 400);
    });
    stmt.finalize();

    const bloodGroups = ['A+', 'A-', 'B+', 'B-', 'O+', 'O-', 'AB+', 'AB-'];
    const invStmt = db.prepare(`INSERT OR REPLACE INTO inventory (bank_id, blood_group, units, capacity) VALUES (?, ?, ?, ?)`);

    bloodBanksData.forEach(b => {
        bloodGroups.forEach(bg => {
            const units = Math.floor(Math.random() * 35) + 5;
            const cap = Math.floor((b.capacity || 400) / 8);
            invStmt.run(b.id, bg, units, cap);
        });
    });

    hospitalsData.forEach(h => {
        bloodGroups.forEach(bg => {
            const units = Math.floor(Math.random() * 15) + 3;
            invStmt.run(h.id, bg, units, 30);
        });
    });
    invStmt.finalize();

    const hStmt = db.prepare(`INSERT OR REPLACE INTO hospitals (id, name, city, lat, lng) VALUES (?, ?, ?, ?, ?)`);
    hospitalsData.forEach(h => {
        hStmt.run(h.id, h.name, h.city, h.lat, h.lng);
    });
    hStmt.finalize();

    console.log(`[SQLite Database] Seeded ${bloodBanksData.length} blood banks and ${hospitalsData.length} hospitals successfully.`);
}

function recordEmergency({ id, hospitalId, bloodGroup, units, condition, status = 'active', urgencyScore = 50 }) {
    return new Promise((resolve) => {
        db.run(
            `INSERT OR REPLACE INTO emergencies (id, hospital_id, blood_group, units, condition, status, urgency_score) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [id, hospitalId, bloodGroup, units, condition, status, urgencyScore],
            (err) => {
                if (err) console.error('[SQLite] recordEmergency error:', err.message);
                resolve();
            }
        );
    });
}

function updateEmergencyStatus(id, status) {
    return new Promise((resolve) => {
        db.run(
            `UPDATE emergencies SET status = ? WHERE id = ?`,
            [status, id],
            (err) => {
                if (err) console.error('[SQLite] updateEmergencyStatus error:', err.message);
                resolve();
            }
        );
    });
}

function setFacilityInventoryUnits(facilityId, bloodGroup, units, capacity = 50) {
    return new Promise((resolve) => {
        db.run(
            `INSERT OR REPLACE INTO inventory (bank_id, blood_group, units, capacity, last_updated) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)`,
            [facilityId, bloodGroup, Math.max(0, units), capacity],
            (err) => {
                if (err) console.error('[SQLite] setFacilityInventoryUnits error:', err.message);
                resolve();
            }
        );
    });
}

function recordDecisionMetric({ requestId, facilityId, facilityType, action, decisionSource, decisionLatencyMs, etaMin = null }) {
    return new Promise((resolve) => {
        db.run(
            `INSERT INTO decision_metrics (request_id, facility_id, facility_type, action, decision_source, decision_latency_ms, eta_min) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [requestId, facilityId, facilityType, action, decisionSource, Math.round(decisionLatencyMs || 0), etaMin],
            (err) => {
                if (err) console.error('[SQLite] recordDecisionMetric error:', err.message);
                resolve();
            }
        );
    });
}

function getDecisionMetricsSummary() {
    return new Promise((resolve) => {
        db.all(
            `SELECT decision_source, action, COUNT(*) AS count, AVG(decision_latency_ms) AS avg_latency_ms
             FROM decision_metrics
             GROUP BY decision_source, action`,
            [],
            (err, summaryRows) => {
                if (err) {
                    console.error('[SQLite] getDecisionMetricsSummary error:', err.message);
                    resolve({ summary: [], recent: [] });
                    return;
                }
                db.all(
                    `SELECT request_id, facility_id, facility_type, action, decision_source, decision_latency_ms, eta_min, created_at
                     FROM decision_metrics
                     ORDER BY id DESC
                     LIMIT 25`,
                    [],
                    (err2, recentRows) => {
                        if (err2) {
                            resolve({ summary: summaryRows || [], recent: [] });
                            return;
                        }
                        resolve({ summary: summaryRows || [], recent: recentRows || [] });
                    }
                );
            }
        );
    });
}

module.exports = {
    db,
    recordEmergency,
    updateEmergencyStatus,
    setFacilityInventoryUnits,
    recordDecisionMetric,
    getDecisionMetricsSummary
};
