import fs from 'node:fs';
import path from 'node:path';

export class RunStore {
  constructor(runsFilePath) {
    this.runsFilePath = runsFilePath;
    this.ensureStorage();
  }

  ensureStorage() {
    const dir = path.dirname(this.runsFilePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    if (!fs.existsSync(this.runsFilePath)) {
      fs.writeFileSync(this.runsFilePath, JSON.stringify({ runs: [] }, null, 2), 'utf-8');
    }
  }

  readAll() {
    this.ensureStorage();
    try {
      const raw = fs.readFileSync(this.runsFilePath, 'utf-8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed.runs) ? parsed.runs : [];
    } catch {
      return [];
    }
  }

  writeAll(runs) {
    this.ensureStorage();
    fs.writeFileSync(this.runsFilePath, JSON.stringify({ runs }, null, 2), 'utf-8');
  }

  listRuns() {
    return this.readAll().sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  }

  getRun(id) {
    return this.readAll().find((item) => item.id === id) || null;
  }

  saveRun(record) {
    const runs = this.readAll();
    const index = runs.findIndex((item) => item.id === record.id);
    if (index >= 0) {
      runs[index] = record;
    } else {
      runs.unshift(record);
    }
    this.writeAll(runs);
    return record;
  }

  updateRun(id, updater) {
    const runs = this.readAll();
    const index = runs.findIndex((item) => item.id === id);
    if (index < 0) return null;
    const updated = updater(runs[index]);
    runs[index] = updated;
    this.writeAll(runs);
    return updated;
  }

  deleteRun(id) {
    const runs = this.readAll();
    const next = runs.filter((item) => item.id !== id);
    if (next.length === runs.length) return false;
    this.writeAll(next);
    return true;
  }
}
