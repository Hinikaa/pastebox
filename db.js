"use strict";

const { DatabaseSync } = require("node:sqlite");

function openDb(path) {
	const db = new DatabaseSync(path);
	db.exec(`
		CREATE TABLE IF NOT EXISTS pastes (
			id TEXT PRIMARY KEY,
			content TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			expires_at INTEGER
		)
	`);
	return db;
}

function insertPaste(db, { id, content, createdAt, expiresAt }) {
	db.prepare("INSERT INTO pastes (id, content, created_at, expires_at) VALUES (?, ?, ?, ?)").run(
		id,
		content,
		createdAt,
		expiresAt
	);
}

function getPaste(db, id, now) {
	const row = db.prepare("SELECT * FROM pastes WHERE id = ?").get(id);
	if (!row) return null;
	if (row.expires_at !== null && row.expires_at < now) {
		db.prepare("DELETE FROM pastes WHERE id = ?").run(id);
		return null;
	}
	return row;
}

function purgeExpired(db, now) {
	return db.prepare("DELETE FROM pastes WHERE expires_at IS NOT NULL AND expires_at < ?").run(now).changes;
}

module.exports = { openDb, insertPaste, getPaste, purgeExpired };
