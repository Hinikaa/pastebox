// node test.js -- real SQLite db in a temp file, real HTTP requests.
"use strict";

const assert = require("assert");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { openDb, purgeExpired } = require("./db.js");
const { createHandler } = require("./server.js");

function request(port, method, urlPath, body) {
	return new Promise((resolve, reject) => {
		const data = body ? Buffer.from(JSON.stringify(body)) : null;
		const req = http.request(
			{ port, method, path: urlPath, headers: data ? { "Content-Type": "application/json" } : {} },
			(res) => {
				let chunks = "";
				res.on("data", (c) => (chunks += c));
				res.on("end", () => resolve({ status: res.statusCode, body: chunks }));
			}
		);
		req.on("error", reject);
		if (data) req.write(data);
		req.end();
	});
}

async function main() {
	const dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pastebox-test-")), "test.sqlite");
	const db = openDb(dbPath);
	const indexHtml = "<html>test</html>";

	const server = http.createServer(createHandler(db, indexHtml));
	await new Promise((resolve) => server.listen(0, resolve));
	const port = server.address().port;

	try {
		const created = await request(port, "POST", "/api/paste", { content: "hello pastebox" });
		assert.strictEqual(created.status, 201);
		const { id, url, raw } = JSON.parse(created.body);
		assert.ok(id && url && raw);

		const rawFetch = await request(port, "GET", raw);
		assert.strictEqual(rawFetch.status, 200);
		assert.strictEqual(rawFetch.body, "hello pastebox");

		const view = await request(port, "GET", url);
		assert.strictEqual(view.status, 200);
		assert.ok(view.body.includes("hello pastebox"));

		const missing = await request(port, "GET", "/does-not-exist");
		assert.strictEqual(missing.status, 404);

		const badBody = await request(port, "POST", "/api/paste", { content: "" });
		assert.strictEqual(badBody.status, 400);

		// expiry: create with a 1-second lifetime, wait for it to pass, confirm it's gone
		const expiring = await request(port, "POST", "/api/paste", { content: "temporary", expiresInSeconds: 1 });
		const expiringId = JSON.parse(expiring.body).id;
		await new Promise((r) => setTimeout(r, 1100));
		const afterExpiry = await request(port, "GET", `/${expiringId}/raw`);
		assert.strictEqual(afterExpiry.status, 404, "expected an expired paste to 404");

		const purged = purgeExpired(db, Date.now());
		assert.ok(purged >= 0);

		console.log("ok");
	} finally {
		server.close();
		db.close();
	}
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
