#!/usr/bin/env node
// Self-hostable pastebin. Zero runtime dependencies: uses node:sqlite on Node 22.5+
// with automatic atomic JSON-file fallback on Node 20.
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { openDb, insertPaste, getPaste, listPastes, purgeExpired, getStorageKind } = require("./db.js");

const pkg = require("./package.json");

const DEFAULT_PORT = 8090;
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_DB = "pastebox.sqlite";
const DEFAULT_MAX_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_RATE_LIMIT_MAX = 30;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;

const SUPPORTED_LANGS = new Set([
	"text",
	"js",
	"ts",
	"python",
	"cpp",
	"lua",
	"bash",
	"json",
	"html",
	"css",
	"sql",
	"diff",
]);

const LANG_ALIASES = Object.freeze({
	plaintext: "text",
	txt: "text",
	plain: "text",
	javascript: "js",
	mjs: "js",
	cjs: "js",
	jsx: "js",
	typescript: "ts",
	tsx: "ts",
	py: "python",
	"c++": "cpp",
	cc: "cpp",
	cxx: "cpp",
	h: "cpp",
	hpp: "cpp",
	sh: "bash",
	shell: "bash",
	zsh: "bash",
	htm: "html",
	xml: "html",
	patch: "diff",
});

const EXPIRY_PRESETS = Object.freeze({
	"10m": 600,
	"1h": 3600,
	"24h": 86400,
	"7d": 604800,
	never: 0,
});

function makeId() {
	return crypto.randomBytes(6).toString("base64url");
}

function escapeHtml(str) {
	return String(str)
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function safeJsonForHtml(obj) {
	return JSON.stringify(obj)
		.replace(/</g, "\\u003c")
		.replace(/>/g, "\\u003e")
		.replace(/&/g, "\\u0026")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");
}

function normalizeLang(rawLang) {
	if (rawLang === undefined || rawLang === null || rawLang === "") {
		return "text";
	}
	if (typeof rawLang !== "string") {
		return null;
	}
	const key = rawLang.trim().toLowerCase();
	if (SUPPORTED_LANGS.has(key)) return key;
	if (Object.prototype.hasOwnProperty.call(LANG_ALIASES, key)) {
		return LANG_ALIASES[key];
	}
	return null;
}

function parseExpiry(parsed) {
	if (parsed.expires !== undefined && parsed.expires !== null && parsed.expires !== "") {
		if (typeof parsed.expires !== "string") {
			return { error: "'expires' must be one of: 10m, 1h, 24h, 7d, never" };
		}
		const key = parsed.expires.trim().toLowerCase();
		if (!Object.prototype.hasOwnProperty.call(EXPIRY_PRESETS, key)) {
			return { error: "'expires' must be one of: 10m, 1h, 24h, 7d, never" };
		}
		return { seconds: EXPIRY_PRESETS[key] };
	}

	if (parsed.expiresInSeconds !== undefined && parsed.expiresInSeconds !== null) {
		if (
			typeof parsed.expiresInSeconds !== "number" ||
			!Number.isFinite(parsed.expiresInSeconds) ||
			parsed.expiresInSeconds < 0
		) {
			return { error: "'expiresInSeconds' must be a non-negative finite number" };
		}
		return { seconds: parsed.expiresInSeconds };
	}

	return { seconds: 0 };
}

class SlidingWindowRateLimiter {
	constructor({ windowMs = DEFAULT_RATE_LIMIT_WINDOW_MS, max = DEFAULT_RATE_LIMIT_MAX, nowFn = Date.now } = {}) {
		this.windowMs = windowMs;
		this.max = max;
		this.nowFn = nowFn;
		this.hits = new Map();
	}

	check(ip) {
		if (this.max <= 0) {
			return { allowed: true, limit: 0, remaining: 0, resetSeconds: 0, retryAfterSeconds: 0 };
		}

		const now = this.nowFn();
		const cutoff = now - this.windowMs;
		let timestamps = this.hits.get(ip);
		if (timestamps) {
			let drop = 0;
			while (drop < timestamps.length && timestamps[drop] <= cutoff) {
				drop++;
			}
			if (drop > 0) {
				timestamps = timestamps.slice(drop);
			}
		} else {
			timestamps = [];
		}

		if (timestamps.length >= this.max) {
			const oldest = timestamps[0];
			const retryMs = Math.max(1, oldest + this.windowMs - now);
			const retryAfterSeconds = Math.ceil(retryMs / 1000);
			this.hits.set(ip, timestamps);
			return {
				allowed: false,
				limit: this.max,
				remaining: 0,
				resetSeconds: retryAfterSeconds,
				retryAfterSeconds,
			};
		}

		timestamps.push(now);
		this.hits.set(ip, timestamps);
		const oldest = timestamps[0];
		const resetSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
		return {
			allowed: true,
			limit: this.max,
			remaining: Math.max(0, this.max - timestamps.length),
			resetSeconds,
			retryAfterSeconds: 0,
		};
	}

	sweep() {
		const cutoff = this.nowFn() - this.windowMs;
		for (const [ip, timestamps] of this.hits.entries()) {
			const active = timestamps.filter((t) => t > cutoff);
			if (active.length === 0) {
				this.hits.delete(ip);
			} else if (active.length !== timestamps.length) {
				this.hits.set(ip, active);
			}
		}
	}
}

function readBody(req, limit) {
	return new Promise((resolve, reject) => {
		const rawLen = req.headers["content-length"];
		if (rawLen !== undefined) {
			const declared = Number(rawLen);
			if (Number.isFinite(declared) && declared > limit) {
				const err = new Error("payload too large");
				err.statusCode = 413;
				reject(err);
				req.resume();
				return;
			}
		}

		let size = 0;
		let settled = false;
		const chunks = [];

		req.on("data", (chunk) => {
			if (settled) return;
			size += chunk.length;
			if (size > limit) {
				settled = true;
				const err = new Error("payload too large");
				err.statusCode = 413;
				reject(err);
				req.resume();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			if (!settled) {
				settled = true;
				resolve(Buffer.concat(chunks).toString("utf8"));
			}
		});
		req.on("error", (err) => {
			if (!settled) {
				settled = true;
				reject(err);
			}
		});
	});
}

function sendJson(res, status, data, extraHeaders = {}) {
	const payload = JSON.stringify(data);
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "no-store",
		...extraHeaders,
	});
	res.end(payload);
}

function sendText(res, status, text, extraHeaders = {}) {
	res.writeHead(status, {
		"Content-Type": "text/plain; charset=utf-8",
		"X-Content-Type-Options": "nosniff",
		"Cache-Control": "no-store",
		...extraHeaders,
	});
	res.end(text);
}

function renderPasteView(indexHtml, paste) {
	const viewModel = {
		id: paste.id,
		title: paste.title || "",
		content: paste.content,
		lang: paste.lang || "text",
		burn: Boolean(paste.burn),
		createdAt: paste.created_at,
		expiresAt: paste.expires_at,
		url: `/${paste.id}`,
		raw: `/raw/${paste.id}`,
	};

	if (typeof indexHtml === "string" && indexHtml.includes("<!--PASTE_DATA-->")) {
		const dataTag = `<script id="paste-data" type="application/json">${safeJsonForHtml(viewModel)}</script>`;
		const fallback = `<noscript><pre style="white-space:pre-wrap;word-break:break-word;font-family:monospace;padding:1rem">${escapeHtml(paste.content)}</pre></noscript>`;
		return indexHtml
			.replace("<!--PASTE_DATA-->", dataTag)
			.replace("<!--PASTE_FALLBACK-->", fallback);
	}

	const escaped = escapeHtml(paste.content);
	return (
		`<!doctype html><meta charset="utf-8"><title>${escapeHtml(paste.title || paste.id)} — pastebox</title>` +
		`<pre style="white-space:pre-wrap;word-break:break-word;font-family:monospace">${escaped}</pre>`
	);
}

function getClientIp(req) {
	return req.socket?.remoteAddress || "unknown";
}

function createHandler(db, indexHtml, options = {}) {
	const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : DEFAULT_MAX_BYTES;
	const nowFn = typeof options.now === "function" ? options.now : Date.now;
	const rateLimiter =
		options.rateLimiter ||
		new SlidingWindowRateLimiter({
			windowMs: options.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS,
			max: options.rateLimitMax ?? DEFAULT_RATE_LIMIT_MAX,
			nowFn,
		});

	return async function handler(req, res) {
		const url = new URL(req.url, "http://localhost");
		const pathname = url.pathname;

		if (pathname === "/favicon.ico") {
			res.writeHead(204);
			res.end();
			return;
		}

		if (pathname === "/health") {
			if (req.method !== "GET") {
				sendJson(res, 405, { error: "method not allowed" }, { Allow: "GET" });
				return;
			}
			sendJson(res, 200, {
				status: "ok",
				storage: getStorageKind(db),
				version: pkg.version,
				maxBytes,
			});
			return;
		}

		if (pathname === "/") {
			if (req.method !== "GET") {
				sendText(res, 405, "method not allowed", { Allow: "GET" });
				return;
			}
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
			res.end(indexHtml);
			return;
		}

		if (pathname === "/api/pastes") {
			if (req.method !== "GET") {
				sendJson(res, 405, { error: "method not allowed" }, { Allow: "GET" });
				return;
			}
			const limitParam = parseInt(url.searchParams.get("limit") || "20", 10);
			const pastes = listPastes(db, nowFn(), Number.isFinite(limitParam) ? limitParam : 20);
			sendJson(res, 200, { pastes });
			return;
		}

		if (pathname === "/api/paste") {
			if (req.method !== "POST") {
				sendJson(res, 405, { error: "method not allowed" }, { Allow: "POST" });
				return;
			}

			const rl = rateLimiter.check(getClientIp(req));
			const rlHeaders =
				rl.limit > 0
					? {
							"X-RateLimit-Limit": String(rl.limit),
							"X-RateLimit-Remaining": String(rl.remaining),
							"X-RateLimit-Reset": String(rl.resetSeconds),
						}
					: {};

			if (!rl.allowed) {
				sendJson(
					res,
					429,
					{ error: "rate limit exceeded, try again later" },
					{ ...rlHeaders, "Retry-After": String(rl.retryAfterSeconds) }
				);
				return;
			}

			let body;
			try {
				body = await readBody(req, maxBytes);
			} catch (e) {
				if (e && e.statusCode === 413) {
					sendJson(res, 413, { error: `payload too large (max ${maxBytes} bytes)` }, { ...rlHeaders, Connection: "close" });
					return;
				}
				sendJson(res, 400, { error: "failed to read request body" }, rlHeaders);
				return;
			}

			let parsed;
			try {
				parsed = JSON.parse(body);
			} catch {
				sendJson(res, 400, { error: "invalid JSON" }, rlHeaders);
				return;
			}

			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				sendJson(res, 400, { error: "request body must be a JSON object" }, rlHeaders);
				return;
			}

			if (typeof parsed.content !== "string" || parsed.content.length === 0) {
				sendJson(res, 400, { error: "'content' must be a non-empty string" }, rlHeaders);
				return;
			}

			let title = "";
			if (parsed.title !== undefined && parsed.title !== null) {
				if (typeof parsed.title !== "string") {
					sendJson(res, 400, { error: "'title' must be a string" }, rlHeaders);
					return;
				}
				title = parsed.title.trim().slice(0, 120);
			}

			const lang = normalizeLang(parsed.lang);
			if (!lang) {
				sendJson(
					res,
					400,
					{ error: `'lang' must be one of: ${Array.from(SUPPORTED_LANGS).join(", ")}` },
					rlHeaders
				);
				return;
			}

			if (parsed.burn !== undefined && typeof parsed.burn !== "boolean") {
				sendJson(res, 400, { error: "'burn' must be a boolean" }, rlHeaders);
				return;
			}
			const burn = Boolean(parsed.burn);

			const expiry = parseExpiry(parsed);
			if (expiry.error) {
				sendJson(res, 400, { error: expiry.error }, rlHeaders);
				return;
			}

			const id = makeId();
			const now = nowFn();
			const expiresAt = expiry.seconds > 0 ? now + expiry.seconds * 1000 : null;

			insertPaste(db, {
				id,
				title,
				content: parsed.content,
				lang,
				burn,
				createdAt: now,
				expiresAt,
			});

			sendJson(
				res,
				201,
				{
					id,
					url: `/${id}`,
					raw: `/raw/${id}`,
					title,
					lang,
					burn,
					createdAt: now,
					expiresAt,
				},
				rlHeaders
			);
			return;
		}

		const apiPasteMatch = pathname.match(/^\/api\/paste\/([A-Za-z0-9_-]+)$/);
		if (apiPasteMatch) {
			if (req.method !== "GET") {
				sendJson(res, 405, { error: "method not allowed" }, { Allow: "GET" });
				return;
			}
			const paste = getPaste(db, apiPasteMatch[1], nowFn());
			if (!paste) {
				sendJson(res, 404, { error: "not found or expired" });
				return;
			}
			sendJson(res, 200, {
				id: paste.id,
				title: paste.title || "",
				content: paste.content,
				lang: paste.lang || "text",
				burn: Boolean(paste.burn),
				createdAt: paste.created_at,
				expiresAt: paste.expires_at,
				url: `/${paste.id}`,
				raw: `/raw/${paste.id}`,
			});
			return;
		}

		const rawMatch = pathname.match(/^\/raw\/([A-Za-z0-9_-]+)$/) || pathname.match(/^\/([A-Za-z0-9_-]+)\/raw$/);
		if (rawMatch) {
			if (req.method !== "GET") {
				sendText(res, 405, "method not allowed", { Allow: "GET" });
				return;
			}
			const paste = getPaste(db, rawMatch[1], nowFn());
			if (!paste) {
				sendText(res, 404, "not found or expired");
				return;
			}
			sendText(res, 200, paste.content);
			return;
		}

		const viewMatch = pathname.match(/^\/([A-Za-z0-9_-]+)$/);
		if (viewMatch) {
			if (req.method !== "GET") {
				sendText(res, 405, "method not allowed", { Allow: "GET" });
				return;
			}
			const paste = getPaste(db, viewMatch[1], nowFn());
			if (!paste) {
				sendText(res, 404, "not found or expired");
				return;
			}
			res.writeHead(200, {
				"Content-Type": "text/html; charset=utf-8",
				"Cache-Control": "no-store",
			});
			res.end(renderPasteView(indexHtml, paste));
			return;
		}

		sendText(res, 404, "not found");
	};
}

function parsePositiveInt(val, flagName) {
	if (!/^\d+$/.test(String(val))) {
		throw new Error(`${flagName} expects a positive integer, got '${val}'`);
	}
	const n = Number(val);
	if (!Number.isSafeInteger(n) || n <= 0) {
		throw new Error(`${flagName} expects a positive integer, got '${val}'`);
	}
	return n;
}

function parsePort(val, flagName) {
	if (!/^\d+$/.test(String(val))) {
		throw new Error(`${flagName} expects an integer between 0 and 65535, got '${val}'`);
	}
	const n = Number(val);
	if (!Number.isSafeInteger(n) || n < 0 || n > 65535) {
		throw new Error(`${flagName} expects an integer between 0 and 65535, got '${val}'`);
	}
	return n;
}

function parseCliArgs(argv) {
	const config = {
		port: parseInt(process.env.PORT || String(DEFAULT_PORT), 10),
		host: process.env.PASTEBOX_HOST || process.env.HOST || DEFAULT_HOST,
		dbPath: process.env.PASTEBOX_DB || DEFAULT_DB,
		maxBytes: parseInt(process.env.PASTEBOX_MAX_BYTES || String(DEFAULT_MAX_BYTES), 10),
		rateLimitMax: parseInt(process.env.PASTEBOX_RATE_LIMIT || String(DEFAULT_RATE_LIMIT_MAX), 10),
		help: false,
		version: false,
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const nextVal = () => {
			if (i + 1 >= argv.length) {
				throw new Error(`Missing value for ${arg}`);
			}
			return argv[++i];
		};

		if (arg === "--help" || arg === "-h") {
			config.help = true;
		} else if (arg === "--version" || arg === "-v") {
			config.version = true;
		} else if (arg === "--port" || arg === "-p") {
			config.port = parsePort(nextVal(), arg);
		} else if (arg.startsWith("--port=")) {
			config.port = parsePort(arg.slice("--port=".length), "--port");
		} else if (arg === "--host" || arg === "-H") {
			config.host = nextVal();
		} else if (arg.startsWith("--host=")) {
			config.host = arg.slice("--host=".length);
		} else if (arg === "--db" || arg === "-d") {
			config.dbPath = nextVal();
		} else if (arg.startsWith("--db=")) {
			config.dbPath = arg.slice("--db=".length);
		} else if (arg === "--max-bytes" || arg === "-m") {
			config.maxBytes = parsePositiveInt(nextVal(), arg);
		} else if (arg.startsWith("--max-bytes=")) {
			config.maxBytes = parsePositiveInt(arg.slice("--max-bytes=".length), "--max-bytes");
		} else if (arg === "--rate-limit") {
			config.rateLimitMax = parsePositiveInt(nextVal(), arg);
		} else if (arg.startsWith("--rate-limit=")) {
			config.rateLimitMax = parsePositiveInt(arg.slice("--rate-limit=".length), "--rate-limit");
		} else {
			throw new Error(`Unknown option: ${arg}`);
		}
	}

	return config;
}

function printHelp() {
	console.log(`pastebox v${pkg.version} — self-hostable pastebin with zero runtime dependencies

Usage:
  pastebox [options]

Options:
  -p, --port <port>        HTTP listen port (env: PORT, default: ${DEFAULT_PORT})
  -H, --host <host>        Bind address (env: PASTEBOX_HOST, default: ${DEFAULT_HOST})
  -d, --db <path>          Database file path (env: PASTEBOX_DB, default: ${DEFAULT_DB})
  -m, --max-bytes <bytes>  Max paste payload in bytes (env: PASTEBOX_MAX_BYTES, default: ${DEFAULT_MAX_BYTES})
      --rate-limit <n>     Max paste creations per IP per minute (env: PASTEBOX_RATE_LIMIT, default: ${DEFAULT_RATE_LIMIT_MAX})
  -h, --help               Show this help message
  -v, --version            Show version number`);
}

function main() {
	let config;
	try {
		config = parseCliArgs(process.argv.slice(2));
	} catch (err) {
		console.error(`pastebox: ${err.message}`);
		console.error("Run 'pastebox --help' for usage.");
		process.exit(1);
	}

	if (config.help) {
		printHelp();
		process.exit(0);
	}

	if (config.version) {
		console.log(`pastebox v${pkg.version}`);
		process.exit(0);
	}

	const db = openDb(config.dbPath);
	const indexHtml = fs.readFileSync(path.join(__dirname, "public", "index.html"), "utf8");
	const rateLimiter = new SlidingWindowRateLimiter({
		windowMs: DEFAULT_RATE_LIMIT_WINDOW_MS,
		max: config.rateLimitMax,
	});

	setInterval(() => {
		purgeExpired(db, Date.now());
		rateLimiter.sweep();
	}, 60_000).unref();

	const server = http.createServer(
		createHandler(db, indexHtml, {
			maxBytes: config.maxBytes,
			rateLimiter,
		})
	);

	server.listen(config.port, config.host, () => {
		const addr = server.address();
		const displayHost = addr && typeof addr === "object" ? addr.address : config.host;
		const displayPort = addr && typeof addr === "object" ? addr.port : config.port;
		console.log(
			`pastebox v${pkg.version} listening on http://${displayHost}:${displayPort} ` +
				`(storage: ${getStorageKind(db)}, db: ${config.dbPath}, maxBytes: ${config.maxBytes})`
		);
	});

	const shutdown = () => {
		server.close(() => {
			db.close();
			process.exit(0);
		});
		if (typeof server.closeAllConnections === "function") {
			server.closeAllConnections();
		}
	};
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
}

if (require.main === module) {
	main();
}

module.exports = {
	createHandler,
	SlidingWindowRateLimiter,
	SUPPORTED_LANGS,
	EXPIRY_PRESETS,
	normalizeLang,
	parseCliArgs,
};
