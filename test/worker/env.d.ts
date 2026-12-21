import type { D1Migration } from "cloudflare:test";
import type { Env as WorkerEnv } from "../../src/env.js";
import type { FakeSftpEndpoint, FakeSftpKeys, FakeSftpServerName } from "../fakes/fake-sftp.js";

declare global {
  namespace Cloudflare {
    // `env` from cloudflare:workers / cloudflare:test inside the worker test project.
    interface Env extends WorkerEnv {
      TEST_MIGRATIONS: D1Migration[];
      /** An empty scratch database for the migration tests (vitest.worker.config.ts). */
      MIGRATION_DB: D1Database;
      /** Private key of the fake Access team at access.fake.test (vitest.worker.config.ts). */
      TEST_ACCESS_PRIVATE_JWK: JsonWebKey & { kid: string };
      /** Port of the node:net echo server on 127.0.0.1 for the TCP probe (vitest.worker.config.ts). */
      TEST_TCP_ECHO_PORT: number;
      /**
       * The test SFTP server (vitest.worker.config.ts, test/fakes/fake-sftp.ts): how tests reach
       * it ("tcp": cloudflare:sockets to 127.0.0.1), each server's port and host key, and the
       * user keys generated for this run. Build providers through test/worker/sftp-dial.ts.
       */
      TEST_SFTP: {
        transport: "tcp" | "tunnel";
        servers: Record<FakeSftpServerName, FakeSftpEndpoint>;
        keys: FakeSftpKeys;
      };
    }
    // Types `exports.default` from cloudflare:workers as the Worker's main module.
    interface GlobalProps {
      mainModule: typeof import("../../src/index.js");
    }
  }
}
