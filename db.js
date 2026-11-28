"use strict";

const fs = require("fs");
const path = require("path");

let DatabaseSync = null;
try {
	({ DatabaseSync } = require("node:sqlite"));
} catch {
	DatabaseSync = null;
}

class JsonStore {
	constructor(filePath) {
		this._isJsonStore = true;
		this.filePath = filePath;
		this.records = new Map();
		this.closed = false;

		if (filePath && filePath !== ":memory:" && fs.existsSync(filePath)) {
			const raw = fs.readFileSync(filePath, "utf8").trim();
			if (raw.length > 0) {
				const parsed = JSON.parse(raw);
				const rows = Array.isArray(parsed.pastes) ? parsed.pastes : [];
				for (const row of rows) {
					if (row && typeof row.id === "string") {
						this.records.set(row.id, {
							id: row.id,
							title: typeof row.title === "string" ? row.title : "",
							content: String(row.content || ""),
							lang: typeof row.lang === "string" ? row.lang : "text",
							burn: row.burn ? 1 : 0,
							created_at: Number(row.created_at) || 0,
							expires_at: row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at),
						});
					}
				}
			}
		}
	}

	_flush() {
		if (this.closed || !this.filePath || this.filePath === ":memory:") return;
		const dir = path.dirname(this.filePath);
		if (dir && dir !== ".") {
			fs.mkdirSync(dir, { recursive: true });
		}
		const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
		const payload = JSON.stringify({ pastes: Array.from(this.records.values()) });
		fs.writeFileSync(tmpPath, payload, "utf8");
		fs.renameSync(tmpPath, this.filePath);
	}

	close() {
		if (!this.closed) {
			this._flush();
			this.closed = true;
		}
	}
}

function ensureSqliteSchema(db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS pastes (
			id TEXT PRIMARY KEY,
			title TEXT NOT NULL DEFAULT '',
			content TEXT NOT NULL,
			lang TEXT NOT NULL DEFAULT 'text',
			burn INTEGER NOT NULL DEFAULT 0,
			created_at INTEGER NOT NULL,
			expires_at INTEGER
		)
	`);

	const cols = new Set(
		db.prepare("PRAGMA table_info(pastes)").all().map((c) => c.name)
	);
	if (!cols.has("title")) {
		db.exec("ALTER TABLE pastes ADD COLUMN title TEXT NOT NULL DEFAULT ''");
	}
	if (!cols.has("lang")) {
		db.exec("ALTER TABLE pastes ADD COLUMN lang TEXT NOT NULL DEFAULT 'text'");
	}
	if (!cols.has("burn")) {
		db.exec("ALTER TABLE pastes ADD COLUMN burn INTEGER NOT NULL DEFAULT 0");
	}
}

function openDb(dbPath, options = {}) {
	const driver = options.driver || "auto";
	const useSqlite = driver === "sqlite" || (driver === "auto" && DatabaseSync !== null);

	if (useSqlite) {
		if (!DatabaseSync) {
			throw new Error("node:sqlite is not available in this Node.js runtime");
		}
		if (dbPath && dbPath !== ":memory:") {
			const dir = path.dirname(dbPath);
			if (dir && dir !== ".") {
				fs.mkdirSync(dir, { recursive: true });
			}
		}
		const db = new DatabaseSync(dbPath);
		ensureSqliteSchema(db);
		return db;
	}

	return new JsonStore(dbPath);
}

function getStorageKind(db) {
	return db && db._isJsonStore ? "json" : "sqlite";
}

function insertPaste(db, { id, title = "", content, lang = "text", burn = false, createdAt, expiresAt = null }) {
	const normalized = {
		id,
		title: String(title || ""),
		content,
		lang: String(lang || "text"),
		burn: burn ? 1 : 0,
		created_at: createdAt,
		expires_at: expiresAt === undefined ? null : expiresAt,
	};

	if (db._isJsonStore) {
		db.records.set(id, normalized);
		db._flush();
		return;
	}

	db.prepare(
		"INSERT INTO pastes (id, title, content, lang, burn, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
	).run(
		normalized.id,
		normalized.title,
		normalized.content,
		normalized.lang,
		normalized.burn,
		normalized.created_at,
		normalized.expires_at
	);
}

function getPaste(db, id, now = Date.now()) {
	if (db._isJsonStore) {
		const row = db.records.get(id);
		if (!row) return null;
		if (row.expires_at !== null && row.expires_at <= now) {
			db.records.delete(id);
			db._flush();
			return null;
		}
		const result = {
			id: row.id,
			title: row.title || "",
			content: row.content,
			lang: row.lang || "text",
			burn: Boolean(row.burn),
			created_at: row.created_at,
			expires_at: row.expires_at,
		};
		if (row.burn) {
			db.records.delete(id);
			db._flush();
		}
		return result;
	}

	const row = db.prepare("SELECT id, title, content, lang, burn, created_at, expires_at FROM pastes WHERE id = ?").get(id);
	if (!row) return null;
	if (row.expires_at !== null && row.expires_at <= now) {
		db.prepare("DELETE FROM pastes WHERE id = ?").run(id);
		return null;
	}
	const result = {
		id: row.id,
		title: row.title || "",
		content: row.content,
		lang: row.lang || "text",
		burn: Boolean(row.burn),
		created_at: row.created_at,
		expires_at: row.expires_at,
	};
	if (row.burn) {
		db.prepare("DELETE FROM pastes WHERE id = ?").run(id);
	}
	return result;
}

function listPastes(db, now = Date.now(), limit = 20) {
	const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));
	const summarize = (row) => {
		const content = row.content || "";
		const lines = content.length === 0 ? 0 : content.split("\n").length;
		const firstLines = content.split("\n").slice(0, 3).join("\n");
		const preview = firstLines.length > 140 ? firstLines.slice(0, 140) + "..." : firstLines;
		return {
			id: row.id,
			title: row.title || "",
			lang: row.lang || "text",
			bytes: Buffer.byteLength(content, "utf8"),
			lines,
			createdAt: row.created_at,
			expiresAt: row.expires_at,
			preview,
		};
	};

	if (db._isJsonStore) {
		const active = [];
		let changed = false;
		for (const [id, row] of db.records.entries()) {
			if (row.expires_at !== null && row.expires_at <= now) {
				db.records.delete(id);
				changed = true;
				continue;
			}
			if (!row.burn) {
				active.push(row);
			}
		}
		if (changed) db._flush();
		active.sort((a, b) => b.created_at - a.created_at);
		return active.slice(0, safeLimit).map(summarize);
	}

	const rows = db
		.prepare(
			"SELECT id, title, content, lang, created_at, expires_at FROM pastes WHERE burn = 0 AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at DESC LIMIT ?"
		)
		.all(now, safeLimit);
	return rows.map(summarize);
}

function purgeExpired(db, now = Date.now()) {
	if (db._isJsonStore) {
		let count = 0;
		for (const [id, row] of db.records.entries()) {
			if (row.expires_at !== null && row.expires_at <= now) {
				db.records.delete(id);
				count++;
			}
		}
		if (count > 0) db._flush();
		return count;
	}

	return db.prepare("DELETE FROM pastes WHERE expires_at IS NOT NULL AND expires_at <= ?").run(now).changes;
}

module.exports = {
	openDb,
	insertPaste,
	getPaste,
	listPastes,
	purgeExpired,
	getStorageKind,
	hasNativeSqlite: DatabaseSync !== null,
};
