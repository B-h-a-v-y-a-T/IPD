# RaktaSetu EOC — Deployment & Multiplayer Guide

## Architecture
- **Single-URL Node.js + Express + Socket.IO Server** (`backend/server.js`)
  - Serves the `frontend/` static assets on `/`
  - Exposes REST API (`/api/config`, `/api/dashboard`, `/api/research/metrics`, `/api/emergency`)
  - Runs real-time multiplayer state & 6-agent orchestration over Socket.IO
  - Persists emergencies, inventory, and decision latency metrics (`human` vs `ai_autonomous`) in SQLite (`backend/blood_bank.db`, auto-seeded from `backend/config/*.json` on fresh startup)

---

## Run Locally

```bash
npm install
npm start
```

By default the server binds to `process.env.PORT || 3000` (`http://localhost:3000`).

---

## Testing Multiplayer Locally (Multiple Browser Tabs)

1. Open `http://localhost:3000` in **Tab 1**, enter a name (optional), and claim a Hospital (e.g., **KEM Hospital**).
2. Open `http://localhost:3000` in **Tab 2**, and claim a nearby Hospital or Blood Bank (e.g., **Tata Memorial Hospital** or **Red Cross Blood Bank**).
3. (Optional) Open **Tab 3** and click **Join as Spectator**.
4. In **Tab 1**, select a blood type & units in the sidebar and click **AUTO-CALCULATE & DISPATCH OPTIMAL ROUTE**.
5. **Tab 2** will ring with an audible bell chime and display an incoming request card with a 25-second countdown. Click **Accept & Dispatch** in Tab 2 (or wait to watch AI autonomous nodes respond in 2–12s).
6. All tabs synchronize the live ambulance route, mid-transit reroutes, traversed path erasure, inventory deduction on arrival, and multi-agent feed.
7. View research metrics anytime at `GET /api/research/metrics`.

---

## Deploy to Render

This repository includes `render.yaml` configured for a single Node.js Web Service:

1. Push this repository to GitHub/GitLab.
2. In Render, click **New + -> Blueprint** (or **Web Service**) and select the repository.
3. Render automatically reads `render.yaml`:
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Health Check:** `/api/dashboard`
4. Once deployed, share the single `https://<your-app>.onrender.com` URL with multiple users to participate simultaneously.

> **Note:** Render's free tier uses an ephemeral filesystem, so `backend/database.js` automatically recreates tables and seeds initial facilities/inventory from `backend/config/*.json` whenever the instance restarts.
