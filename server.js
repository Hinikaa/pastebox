#!/usr/bin/env node
// Self-hostable pastebin. SQLite storage via node's built-in node:sqlite
// (no better-sqlite3, no ORM), expiry, raw view, minimal web UI.
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { openDb, insertPaste, getPaste, purgeExpired } = require("./db.js");

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB per paste, enough for real text without becoming a file host

function makeId() {
	return crypto.randomBytes(6).toString("base64url");
}

function readBody(req, limit) {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks = [];
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > limit) {
				reject(new Error("payload too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

function createHandler(db, indexHtml) {
	return async function handler(req, res) {
		const url = new URL(req.url, "http://localhost");

		if (req.method === "GET" && url.pathname === "/") {
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
			res.end(indexHtml);
			return;
		}

		if (req.method === "POST" && url.pathname === "/api/paste") {
			let body;
			try {
				body = await readBody(req, MAX_BODY_BYTES);
			} catch (e) {
				res.writeHead(413, { "Content-Type": "text/plain" });
				res.end("payload too large");
				return;
			}
			let parsed;
			try {
				parsed = JSON.parse(body);
			} catch (e) {
				res.writeHead(400, { "Content-Type": "text/plain" });
				res.end("invalid JSON");
				return;
			}
			if (typeof parsed.content !== "string" || parsed.content.length === 0) {
				res.writeHead(400, { "Content-Type": "text/plain" });
				res.end("'content' must be a non-empty string");
				return;
			}
			const id = makeId();
			const now = Date.now();
			const expiresAt = parsed.expiresInSeconds ? now + parsed.expiresInSeconds * 1000 : null;
			insertPaste(db, { id, content: parsed.content, createdAt: now, expiresAt });
			res.writeHead(201, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ id, url: `/${id}`, raw: `/${id}/raw` }));
			return;
		}

		const rawMatch = url.pathname.match(/^\/([A-Za-z0-9_-]+)\/raw$/);
		const viewMatch = url.pathname.match(/^\/([A-Za-z0-9_-]+)$/);

		if (req.method === "GET" && rawMatch) {
			const paste = getPaste(db, rawMatch[1], Date.now());
			if (!paste) {
				res.writeHead(404, { "Content-Type": "text/plain" });
				res.end("not found or expired");
				return;
			}
			res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
			res.end(paste.content);
			return;
		}

		if (req.method === "GET" && viewMatch) {
			const paste = getPaste(db, viewMatch[1], Date.now());
			if (!paste) {
				res.writeHead(404, { "Content-Type": "text/plain" });
				res.end("not found or expired");
				return;
			}
			const escaped = paste.content
				.replace(/&/g, "&amp;")
				.replace(/</g, "&lt;")
				.replace(/>/g, "&gt;");
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
			res.end(`<!doctype html><meta charset="utf-8"><title>${viewMatch[1]}</title>` +
				`<pre style="white-space:pre-wrap;word-break:break-word;font-family:monospace">${escaped}</pre>`);
			return;
		}

		res.writeHead(404, { "Content-Type": "text/plain" });
		res.end("not found");
	};
}

function main() {
	const dbPath = process.env.PASTEBOX_DB || "pastebox.sqlite";
	const port = parseInt(process.env.PORT || "8090", 10);
	const db = openDb(dbPath);
	const indexHtml = fs.readFileSync(path.join(__dirname, "public", "index.html"), "utf8");

	setInterval(() => purgeExpired(db, Date.now()), 60_000).unref();

	const server = http.createServer(createHandler(db, indexHtml));
	server.listen(port, () => {
		console.log(`pastebox listening on http://localhost:${port} (db: ${dbPath})`);
	});
}

if (require.main === module) {
	main();
}

module.exports = { createHandler };
