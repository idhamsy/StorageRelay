// Starts the test SFTP server by hand, for the preview check (Plan 3B, Task 11):
//
//   node --experimental-strip-types test/fakes/run-fake-sftp.mjs        (Ctrl-C to stop)
//
// Prints each server's port and host-key fingerprint and the test account, and serves the
// control API (the same one the worker tests reach at http://sftp.fake.test) on a second
// 127.0.0.1 port: http://127.0.0.1:<port>/<server>/__dump and so on. Everything listens on
// 127.0.0.1 only. No password or key is printed: the password account's password is the
// FAKE_SFTP_PASSWORD constant in test/fakes/fake-sftp.ts, and the user keys exist only in memory.

import { createServer } from "node:http";
import { FAKE_SFTP_PASSWORD_USER, FAKE_SFTP_SERVER_NAMES, startFakeSftp } from "./fake-sftp.ts";

const HOST = "127.0.0.1";
const fake = await startFakeSftp();

const controlServer = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const method = req.method ?? "GET";
    const request = new Request(`http://sftp.fake.test${req.url ?? "/"}`, {
      method,
      headers: { "content-type": "application/json" },
      body: method === "GET" || method === "HEAD" ? undefined : Buffer.concat(chunks),
    });
    const response = await fake.control(request);
    res.writeHead(response.status, { "content-type": response.headers.get("content-type") ?? "application/json" });
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (err) {
    console.error(err);
    res.writeHead(500, { "content-type": "text/plain" });
    res.end("internal error (see this server's log)");
  }
});
await new Promise((resolve, reject) => {
  controlServer.once("error", reject);
  controlServer.listen(0, HOST, () => resolve(undefined));
});
const controlPort = controlServer.address().port;

console.log("test SFTP server (Plan 3B fake), 127.0.0.1 only");
for (const name of FAKE_SFTP_SERVER_NAMES) {
  const s = fake.servers[name];
  console.log(`  ${name.padEnd(5)} port ${s.port}  host key ${s.hostKeyType} ${s.hostKeySha256}`);
}
console.log(`  account: user "${FAKE_SFTP_PASSWORD_USER}", password = FAKE_SFTP_PASSWORD in test/fakes/fake-sftp.ts`);
console.log(`  control API: http://${HOST}:${controlPort}/<main|plain|gcm>/__dump (also __listener, __unlisten, __reset, __seed, __fault, __options, __log, __stats)`);

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    controlServer.close();
    void fake.close().finally(() => process.exit(0));
  });
}
