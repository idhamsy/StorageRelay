#!/usr/bin/env node
import { Readable } from "node:stream";
import { run } from "../dist/main.js";

/**
 * Binary stdout as a web WritableStream. Each write resolves once Node has
 * flushed it, which gives backpressure. A closed pipe (EPIPE) arrives both as a
 * write error and as an 'error' event; the listener keeps the event from
 * crashing the process, and the failed write rejects so the command decides
 * the outcome (run() maps it to a normal error unless decrypt had already
 * verified everything).
 */
function stdoutSink() {
  let failure;
  process.stdout.on("error", (err) => {
    failure ??= err;
  });
  return new WritableStream({
    write(chunk) {
      if (failure) return Promise.reject(failure);
      return new Promise((resolve, reject) => {
        process.stdout.write(chunk, (err) => (err ? reject(err) : resolve()));
      });
    },
  });
}

const code = await run(process.argv.slice(2), {
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
  env: process.env,
  // Created only when a command reads "-", so a terminal's stdin is never touched otherwise.
  stdin: () => Readable.toWeb(process.stdin),
  stdoutBinary: stdoutSink(),
});
// exitCode rather than process.exit(): lets pending stdout/stderr writes to a
// pipe flush before the process ends.
process.exitCode = code;
