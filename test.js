// Real HTTP & DB integration tests for pastebox (SQLite + JSON fallback).
"use strict";

const assert = require("assert");
const { execFileSync, spawn } = require("child_process");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const { openDb, purgeExpired, getStorageKind, hasNativeSqlite } = require("./db.js");
const { createHandler, SUPPORTED_LANGS } = require("./server.js");

function request(port, method, urlPath, rawOrJson, extraHeaders = {}) {
	return new Promise((resolve, reject) => {
		let bodyBuf = null;
		const headers = { ...extraHeaders };
		if (rawOrJson !== undefined && rawOrJson !== null) {
			if (typeof rawOrJson === "string") {
				bodyBuf = Buffer.from(rawOrJson, "utf8");
			} else if (Buffer.isBuffer(rawOrJson)) {
				bodyBuf = rawOrJson;
			} else {
				bodyBuf = Buffer.from(JSON.stringify(rawOrJson), "utf8");
				if (!headers["Content-Type"]) {
					headers["Content-Type"] = "application/json";
				}
			}
		}

		const req = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers, agent: false }, (res) => {
			const chunks = [];
			res.on("data", (c) => chunks.push(c));
			res.on("end", () => {
				resolve({
					status: res.statusCode,
					headers: res.headers,
					body: Buffer.concat(chunks).toString("utf8"),
				});
			});
		});
		req.on("error", reject);
		if (bodyBuf) req.write(bodyBuf);
		req.end();
	});
}

function chunkedPost(port, urlPath, text) {
	return new Promise((resolve, reject) => {
		const req = http.request(
			{
				host: "127.0.0.1",
				port,
				method: "POST",
				path: urlPath,
				agent: false,
				headers: {
					"Content-Type": "application/json",
					"Transfer-Encoding": "chunked",
				},
			},
			(res) => {
				const chunks = [];
				res.on("data", (c) => chunks.push(c));
				res.on("end", () => {
					resolve({
						status: res.statusCode,
						headers: res.headers,
						body: Buffer.concat(chunks).toString("utf8"),
					});
				});
			}
		);
		req.on("error", reject);
		const mid = Math.floor(text.length / 2);
		req.write(text.slice(0, mid));
		req.write(text.slice(mid));
		req.end();
	});
}

async function runCoreSuite(driverLabel, dbOptions) {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `pastebox-test-${driverLabel}-`));
	const dbPath = path.join(tmpDir, driverLabel === "json" ? "store.json" : "store.sqlite");
	const db = openDb(dbPath, dbOptions);
	const realIndexHtml = fs.readFileSync(path.join(__dirname, "public", "index.html"), "utf8");

	let fakeNow = 1_700_000_000_000;
	const server = http.createServer(
		createHandler(db, realIndexHtml, {
			maxBytes: 2048,
			rateLimitMax: 50,
			rateLimitWindowMs: 60_000,
			now: () => fakeNow,
		})
	);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = server.address().port;

	try {
		// 1. Home page & health
		const home = await request(port, "GET", "/");
		assert.strictEqual(home.status, 200);
		assert.ok(home.body.includes("pastebox"));

		const health = await request(port, "GET", "/health");
		assert.strictEqual(health.status, 200);
		const healthJson = JSON.parse(health.body);
		assert.strictEqual(healthJson.status, "ok");
		assert.strictEqual(healthJson.storage, getStorageKind(db));
		assert.strictEqual(healthJson.maxBytes, 2048);

		// 2. Create, fetch HTML, fetch raw (/raw/:id and /:id/raw), fetch JSON API
		const xssContent = 'const msg = "</script><img src=x onerror=alert(1)>";';
		const created = await request(port, "POST", "/api/paste", {
			title: "greeting.js",
			content: xssContent,
			lang: "js",
			expires: "24h",
		});
		assert.strictEqual(created.status, 201);
		const data = JSON.parse(created.body);
		assert.ok(data.id);
		assert.strictEqual(data.url, `/${data.id}`);
		assert.strictEqual(data.raw, `/raw/${data.id}`);
		assert.strictEqual(data.title, "greeting.js");
		assert.strictEqual(data.lang, "js");
		assert.strictEqual(data.burn, false);
		assert.strictEqual(data.expiresAt, fakeNow + 86400 * 1000);

		const raw1 = await request(port, "GET", data.raw);
		assert.strictEqual(raw1.status, 200);
		assert.strictEqual(raw1.headers["x-content-type-options"], "nosniff");
		assert.strictEqual(raw1.body, xssContent);

		const rawAlias = await request(port, "GET", `/${data.id}/raw`);
		assert.strictEqual(rawAlias.status, 200);
		assert.strictEqual(rawAlias.body, xssContent);

		const apiFetch = await request(port, "GET", `/api/paste/${data.id}`);
		assert.strictEqual(apiFetch.status, 200);
		assert.strictEqual(JSON.parse(apiFetch.body).content, xssContent);

		const view = await request(port, "GET", data.url);
		assert.strictEqual(view.status, 200);
		assert.ok(!view.body.includes("</script><img"), "HTML output must escape </script> inside JSON payload");
		assert.ok(view.body.includes("greeting.js"));

		// 3. Recent pastes list includes non-burn paste
		const listRes = await request(port, "GET", "/api/pastes");
		assert.strictEqual(listRes.status, 200);
		const listJson = JSON.parse(listRes.body);
		assert.ok(listJson.pastes.some((p) => p.id === data.id && p.lang === "js"));

		// 4. All 12 language tags + aliases + invalid language
		for (const lang of SUPPORTED_LANGS) {
			const res = await request(port, "POST", "/api/paste", { content: `sample ${lang}`, lang });
			assert.strictEqual(res.status, 201, `expected 201 for lang=${lang}`);
			assert.strictEqual(JSON.parse(res.body).lang, lang);
		}
		const aliasRes = await request(port, "POST", "/api/paste", { content: "print(1)", lang: "py" });
		assert.strictEqual(aliasRes.status, 201);
		assert.strictEqual(JSON.parse(aliasRes.body).lang, "python");

		const badLang = await request(port, "POST", "/api/paste", { content: "x", lang: "brainfuck" });
		assert.strictEqual(badLang.status, 400);

		// 5. Burn-after-reading (via raw, view, and API)
		const burnRaw = await request(port, "POST", "/api/paste", {
			title: "secret.txt",
			content: "one-time-token-raw",
			burn: true,
		});
		assert.strictEqual(burnRaw.status, 201);
		const burnRawId = JSON.parse(burnRaw.body).id;

		// Burn pastes must not appear in /api/pastes
		const listAfterBurn = JSON.parse((await request(port, "GET", "/api/pastes")).body);
		assert.ok(!listAfterBurn.pastes.some((p) => p.id === burnRawId), "burn paste must not appear in recent list");

		const firstBurnRead = await request(port, "GET", `/raw/${burnRawId}`);
		assert.strictEqual(firstBurnRead.status, 200);
		assert.strictEqual(firstBurnRead.body, "one-time-token-raw");

		const secondBurnRead = await request(port, "GET", `/raw/${burnRawId}`);
		assert.strictEqual(secondBurnRead.status, 404, "burned paste must 404 on second read");

		const burnView = await request(port, "POST", "/api/paste", { content: "one-time-html", burn: true });
		const burnViewId = JSON.parse(burnView.body).id;
		const viewOnce = await request(port, "GET", `/${burnViewId}`);
		assert.strictEqual(viewOnce.status, 200);
		assert.ok(viewOnce.body.includes("one-time-html"));
		const viewTwice = await request(port, "GET", `/${burnViewId}`);
		assert.strictEqual(viewTwice.status, 404);

		// 6. Expiry presets & purgeExpired
		const presetChecks = [
			["10m", 600_000],
			["1h", 3_600_000],
			["24h", 86_400_000],
			["7d", 604_800_000],
			["never", null],
		];
		for (const [preset, delta] of presetChecks) {
			const res = await request(port, "POST", "/api/paste", { content: `exp ${preset}`, expires: preset });
			assert.strictEqual(res.status, 201);
			const body = JSON.parse(res.body);
			assert.strictEqual(body.expiresAt, delta === null ? null : fakeNow + delta);
		}

		const badPreset = await request(port, "POST", "/api/paste", { content: "x", expires: "99y" });
		assert.strictEqual(badPreset.status, 400);

		const shortPaste = await request(port, "POST", "/api/paste", { content: "ephemeral", expiresInSeconds: 10 });
		const shortId = JSON.parse(shortPaste.body).id;
		fakeNow += 11_000;
		const expiredFetch = await request(port, "GET", `/raw/${shortId}`);
		assert.strictEqual(expiredFetch.status, 404);

		// Create another short paste and test explicit purgeExpired
		const purgeTarget = await request(port, "POST", "/api/paste", { content: "to purge", expiresInSeconds: 5 });
		const purgeId = JSON.parse(purgeTarget.body).id;
		fakeNow += 6_000;
		const purgedCount = purgeExpired(db, fakeNow);
		assert.ok(purgedCount >= 1);
		assert.strictEqual((await request(port, "GET", `/raw/${purgeId}`)).status, 404);

		// 7. Payload size limit (413) via Content-Length and chunked transfer
		const bigBody = JSON.stringify({ content: "a".repeat(2500) });
		const tooLarge = await request(port, "POST", "/api/paste", bigBody, { "Content-Type": "application/json" });
		assert.strictEqual(tooLarge.status, 413);

		const chunkedTooLarge = await chunkedPost(port, "/api/paste", bigBody);
		assert.strictEqual(chunkedTooLarge.status, 413);

		// 8. HTTP error codes (400, 404, 405)
		assert.strictEqual((await request(port, "POST", "/api/paste", "{not json", { "Content-Type": "application/json" })).status, 400);
		assert.strictEqual((await request(port, "POST", "/api/paste", [])).status, 400);
		assert.strictEqual((await request(port, "POST", "/api/paste", { content: "" })).status, 400);
		assert.strictEqual((await request(port, "POST", "/api/paste", { content: "x", title: 123 })).status, 400);
		assert.strictEqual((await request(port, "POST", "/api/paste", { content: "x", burn: "yes" })).status, 400);
		assert.strictEqual((await request(port, "POST", "/api/paste", { content: "x", expiresInSeconds: -5 })).status, 400);

		assert.strictEqual((await request(port, "GET", "/does-not-exist")).status, 404);
		assert.strictEqual((await request(port, "GET", "/raw/does-not-exist")).status, 404);
		assert.strictEqual((await request(port, "GET", "/api/paste/does-not-exist")).status, 404);
		assert.strictEqual((await request(port, "GET", "/unknown/nested/path")).status, 404);

		assert.strictEqual((await request(port, "PUT", "/api/paste", { content: "x" })).status, 405);
		assert.strictEqual((await request(port, "POST", "/api/pastes")).status, 405);
		assert.strictEqual((await request(port, "DELETE", `/raw/${data.id}`)).status, 405);
		assert.strictEqual((await request(port, "POST", "/health")).status, 405);
	} finally {
		server.close();
		db.close();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

async function runRateLimitSuite() {
	const db = openDb(":memory:", { driver: "json" });
	let fakeNow = 2_000_000_000_000;
	const server = http.createServer(
		createHandler(db, "<html>minimal</html>", {
			rateLimitMax: 3,
			rateLimitWindowMs: 5000,
			now: () => fakeNow,
		})
	);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = server.address().port;

	try {
		for (let i = 0; i < 3; i++) {
			const res = await request(port, "POST", "/api/paste", { content: `msg ${i}` });
			assert.strictEqual(res.status, 201);
			assert.strictEqual(res.headers["x-ratelimit-limit"], "3");
			assert.strictEqual(res.headers["x-ratelimit-remaining"], String(2 - i));
		}

		const limited = await request(port, "POST", "/api/paste", { content: "blocked" });
		assert.strictEqual(limited.status, 429);
		assert.ok(Number(limited.headers["retry-after"]) >= 1);

		// Advance clock past 5s sliding window
		fakeNow += 5001;
		const recovered = await request(port, "POST", "/api/paste", { content: "allowed again" });
		assert.strictEqual(recovered.status, 201);
	} finally {
		server.close();
		db.close();
	}
}

async function runRealExpirySuite() {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pastebox-real-ttl-"));
	const dbPath = path.join(tmpDir, "ttl.sqlite");
	const db = openDb(dbPath);
	const server = http.createServer(createHandler(db, "<html>minimal</html>"));
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = server.address().port;

	try {
		const res = await request(port, "POST", "/api/paste", { content: "real-ttl", expiresInSeconds: 1 });
		assert.strictEqual(res.status, 201);
		const id = JSON.parse(res.body).id;
		await new Promise((r) => setTimeout(r, 1100));
		const after = await request(port, "GET", `/raw/${id}`);
		assert.strictEqual(after.status, 404);
	} finally {
		server.close();
		db.close();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

async function runCliSuite() {
	const helpOut = execFileSync(process.execPath, [path.join(__dirname, "server.js"), "--help"], {
		encoding: "utf8",
	});
	assert.ok(helpOut.includes("--port") && helpOut.includes("--max-bytes"));

	const verOut = execFileSync(process.execPath, [path.join(__dirname, "server.js"), "--version"], {
		encoding: "utf8",
	});
	assert.ok(verOut.trim().startsWith("pastebox v"));

	const badCli = (() => {
		try {
			execFileSync(process.execPath, [path.join(__dirname, "server.js"), "--unknown-flag"], {
				stdio: "pipe",
				encoding: "utf8",
			});
			return false;
		} catch (err) {
			return err.status !== 0;
		}
	})();
	assert.ok(badCli, "unknown CLI flag must exit non-zero");

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pastebox-cli-"));
	const dbPath = path.join(tmpDir, "cli.sqlite");
	const child = spawn(
		process.execPath,
		[path.join(__dirname, "server.js"), "--port", "0", "--host", "127.0.0.1", "--db", dbPath, "--max-bytes", "4096"],
		{ stdio: ["ignore", "pipe", "pipe"] }
	);

	try {
		const listeningLine = await new Promise((resolve, reject) => {
			let out = "";
			let errOut = "";
			const timer = setTimeout(() => reject(new Error(`CLI startup timeout: ${out} ${errOut}`)), 5000);
			child.stdout.on("data", (chunk) => {
				out += chunk.toString("utf8");
				const line = out.split("\n").find((l) => l.includes("listening on http://"));
				if (line) {
					clearTimeout(timer);
					resolve(line);
				}
			});
			child.stderr.on("data", (chunk) => {
				errOut += chunk.toString("utf8");
			});
			child.on("exit", (code) => {
				clearTimeout(timer);
				reject(new Error(`CLI exited early with ${code}: ${out} ${errOut}`));
			});
		});

		const m = listeningLine.match(/http:\/\/[^:]+:(\d+)/);
		assert.ok(m, `could not parse listening port from: ${listeningLine}`);
		const port = Number(m[1]);

		const health = await request(port, "GET", "/health");
		assert.strictEqual(health.status, 200);
		assert.strictEqual(JSON.parse(health.body).maxBytes, 4096);
	} finally {
		if (child.exitCode === null && child.signalCode === null) {
			const exited = new Promise((resolve) => child.once("exit", resolve));
			child.kill("SIGTERM");
			await exited;
		}
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

async function main() {
	await runCoreSuite("json", { driver: "json" });
	console.log("  pass: core suite (json)");
	if (hasNativeSqlite) {
		await runCoreSuite("sqlite", { driver: "sqlite" });
		console.log("  pass: core suite (sqlite)");
	}
	await runRateLimitSuite();
	console.log("  pass: rate limit suite");
	await runRealExpirySuite();
	console.log("  pass: real expiry suite");
	await runCliSuite();
	console.log("  pass: cli suite");
	console.log(`ok (sqlite=${hasNativeSqlite})`);
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
