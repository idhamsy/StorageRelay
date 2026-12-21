import { describe, expect, it } from "vitest";
import type { ImportPlan, ImportPlanJob, ImportPlanRemote } from "../../web/src/api.js";
import { emptyOAuthDraft } from "../../web/src/oauth-form.js";
import { emptyDraft } from "../../web/src/remote-form.js";
import {
  aboutLine,
  ADD_BY_HAND,
  ADD_THEN_CHOOSE_AGAIN,
  APPLY_UNCERTAIN,
  applyFailure,
  CONNECT_THEN_CHOOSE_AGAIN,
  FILE_NOT_JSON,
  FILE_NOT_OBJECT,
  FILE_TOO_LARGE,
  FILE_WRONG_FORMAT,
  fileSizeError,
  IMPORT_CHANGED,
  IMPORT_CONNECT_KEY,
  IMPORT_CONNECT_TTL_MS,
  markImportConnect,
  takeImportConnect,
  type FlagStore,
  importedRemoteForm,
  importedRemoteFromState,
  importNavigationState,
  jobStatusText,
  MAX_SETTINGS_FILE_BYTES,
  NO_CONFIG_NOTE,
  planSummary,
  readSettingsFile,
  remoteRowView,
  remoteStatusText,
  remoteTypeLabel,
  resultSummary,
} from "../../web/src/settings-file.js";

const MARKER = "settings-file-test-marker-<b>bold</b>";

const S3_CONFIG = {
  endpoint: "https://s3.eu-central-1.example.com",
  region: "eu-central-1",
  bucket: "archive",
  prefix: "backups",
  accessKeyId: "AKIDEXAMPLE",
  pathStyle: true,
  fixedPartSize: false,
};

const job = (index: number, status: ImportPlanJob["status"], reason?: string): ImportPlanJob => ({
  index,
  name: `job ${index}`,
  status,
  ...(reason === undefined ? {} : { reason }),
});

const plan = (jobs: ImportPlanJob[], remotes: ImportPlanRemote[] = []): ImportPlan => ({
  keyMatches: true,
  remotes,
  jobs,
  create: jobs.filter((j) => j.status === "create").length,
  planHash: "a".repeat(64),
});

describe("readSettingsFile", () => {
  it("readSettingsFile refuses text over 1 MiB and text that is not a JSON object, without echoing it", () => {
    const big = JSON.stringify({ format: "storagerelay-settings", pad: "x".repeat(MAX_SETTINGS_FILE_BYTES) });
    const refusals = [
      [big, FILE_TOO_LARGE],
      // Multi-byte text over 1 MiB in UTF-8 though under 1 Mi characters.
      [JSON.stringify({ format: "storagerelay-settings", pad: "é".repeat(MAX_SETTINGS_FILE_BYTES / 2 + 10) }), FILE_TOO_LARGE],
      [`{ "format": "${MARKER}"`, FILE_NOT_JSON],
      [`not json ${MARKER}`, FILE_NOT_JSON],
      [JSON.stringify([MARKER]), FILE_NOT_OBJECT],
      [JSON.stringify(MARKER), FILE_NOT_OBJECT],
      ["null", FILE_NOT_OBJECT],
      [JSON.stringify({ format: MARKER }), FILE_WRONG_FORMAT],
      [JSON.stringify({ name: MARKER }), FILE_WRONG_FORMAT],
    ] as const;
    for (const [text, message] of refusals) {
      const read = readSettingsFile(text);
      expect(read).toEqual({ ok: false, message });
      if (!read.ok) {
        expect(read.message).not.toContain("settings-file-test-marker");
        expect(read.message).not.toContain("<b>");
      }
    }
  });

  it("accepts a settings object as parsed, for the server to check", () => {
    const file = { format: "storagerelay-settings", version: 1, remotes: [], jobs: [] };
    expect(readSettingsFile(JSON.stringify(file, null, 2))).toEqual({ ok: true, file });
  });

  it("a job's notifyOnSuccess reaches the server as the file has it, and a job without it stays without it", () => {
    const job = { name: "Nightly", srcRemote: "a", dstRemote: "b", transform: "encrypt", kind: "backup" };
    const file = {
      format: "storagerelay-settings",
      version: 1,
      remotes: [],
      jobs: [{ ...job, notifyOnSuccess: true }, { ...job, name: "Older", notifyOnSuccess: false }, { ...job, name: "Oldest" }],
    };
    const read = readSettingsFile(JSON.stringify(file));
    expect(read).toEqual({ ok: true, file });
    const jobs = (read as { ok: true; file: { jobs: Record<string, unknown>[] } }).file.jobs;
    expect(jobs.map((j) => j["notifyOnSuccess"])).toEqual([true, false, undefined]);
    // The server reads the absent field as false (src/engine/settings-file.ts); the page adds nothing.
    expect(Object.hasOwn(jobs[2]!, "notifyOnSuccess")).toBe(false);
  });

  it("still accepts a file exported under the project's former name", () => {
    const file = { format: "edgecrypt-sync-settings", version: 1, remotes: [], jobs: [] };
    expect(readSettingsFile(JSON.stringify(file))).toEqual({ ok: true, file });
    // Any other id is refused as before, a near miss included.
    for (const format of ["edgecrypt-sync-setting", "storagerelay-settings2", "", 1, null]) {
      expect(readSettingsFile(JSON.stringify({ ...file, format }))).toEqual({ ok: false, message: FILE_WRONG_FORMAT });
    }
  });

  it("checks the file's size before it is read", () => {
    expect(fileSizeError(MAX_SETTINGS_FILE_BYTES)).toBeNull();
    expect(fileSizeError(10)).toBeNull();
    expect(fileSizeError(MAX_SETTINGS_FILE_BYTES + 1)).toBe(FILE_TOO_LARGE);
  });
});

describe("planSummary", () => {
  it("planSummary: 2 to create, 1 already there, 1 blocked → the lines, canApply true, 'Import 2 jobs'", () => {
    const s = planSummary(
      plan([job(0, "create"), job(1, "already_there"), job(2, "create"), job(3, "blocked_remote", "the source remote is not in this deployment")]),
    );
    expect(s.lines).toEqual([
      "2 jobs to create, switched off and with mirror deletions off",
      "1 already here",
      "1 waiting for a remote that is not here yet",
    ]);
    expect(s.canApply).toBe(true);
    expect(s.applyLabel).toBe("Import 2 jobs");
    expect(planSummary(plan([job(0, "create")])).applyLabel).toBe("Import 1 job");
  });

  it("planSummary with nothing to create cannot apply and says why", () => {
    const blocked = planSummary(plan([job(0, "already_there"), job(1, "blocked_remote")]));
    expect(blocked.canApply).toBe(false);
    expect(blocked.applyLabel).toBe("Import 0 jobs");
    expect(blocked.lines.at(-1)).toBe("Nothing to import yet: add the missing remotes, then choose the file again.");

    const allHere = planSummary(plan([job(0, "already_there"), job(1, "already_there")]));
    expect(allHere.canApply).toBe(false);
    expect(allHere.lines).toEqual(["2 already here", "Nothing to import: every job in the file is already here."]);

    const taken = planSummary(plan([job(0, "name_taken"), job(1, "invalid")]));
    expect(taken.canApply).toBe(false);
    expect(taken.lines).toEqual([
      "1 not created: another job already has the name",
      "1 not valid",
      "Nothing to import: no job in the file can be created here.",
    ]);

    expect(planSummary(plan([])).lines).toEqual(["Nothing to import: the file holds no jobs."]);
  });
});

describe("remote and job rows", () => {
  it("importedRemoteForm picks the remote form, the Connect form or null by type", () => {
    const s3 = importedRemoteForm("s3", "archive", S3_CONFIG);
    expect(s3?.kind).toBe("form");
    if (s3?.kind === "form") {
      expect(s3.draft.type).toBe("s3");
      expect(s3.draft.name).toBe("archive");
      expect(s3.draft.s3.bucket).toBe("archive");
    }
    for (const type of ["webdav", "sftp"] as const) expect(importedRemoteForm(type, "x", null)?.kind).toBe("form");
    // Plan 2026-12-04: an SFTP remote of the file pre-fills "This server takes whole files only" as the file says (absent → clear).
    const sftpConfig = { host: "sftp.example.com", port: 22, username: "me", auth: "password", root: "", hostKeySha256: `SHA256:${"F".repeat(43)}` };
    for (const [config, ticked] of [
      [{ ...sftpConfig, wholeFiles: true }, true],
      [sftpConfig, false],
    ] as const) {
      const sftp = importedRemoteForm("sftp", "box", config);
      expect(sftp?.kind).toBe("form");
      if (sftp?.kind === "form") expect(sftp.draft.sftp.wholeFiles, JSON.stringify(config)).toBe(ticked);
    }

    const drive = importedRemoteForm("gdrive", "drive", { clientId: "id.apps.googleusercontent.com", account: "me@example.com" });
    expect(drive).toEqual({
      kind: "connect",
      draft: { ...emptyOAuthDraft("gdrive"), name: "drive", clientId: "id.apps.googleusercontent.com", encodeNames: false },
    });
    expect(importedRemoteForm("onedrive", "od", null)?.kind).toBe("connect");
    // Dropbox plan Task 8: a Dropbox remote of the file opens the Connect form with its app key.
    expect(importedRemoteForm("dropbox", "box", { clientId: "dbxappkey", account: "me@example.com", team: true })).toEqual({
      kind: "connect",
      draft: { ...emptyOAuthDraft("dropbox"), name: "box", clientId: "dbxappkey" },
    });
    expect(remoteTypeLabel("dropbox")).toBe("Dropbox");
    expect(remoteRowView({ name: "box", type: "dropbox", status: "missing", config: { clientId: "dbxappkey", account: "me@example.com" } })).toMatchObject({
      status: "Missing",
      canAdd: true,
      notes: [CONNECT_THEN_CHOOSE_AGAIN],
    });
    // pCloud plan Task 8: a pCloud remote of the file opens the Connect form with its client ID (no tenant, no name option, not the region).
    expect(importedRemoteForm("pcloud", "pc", { clientId: "pcclient", account: "me@example.com", region: "eu", encodeNames: true })).toEqual({
      kind: "connect",
      draft: { ...emptyOAuthDraft("pcloud"), name: "pc", clientId: "pcclient" },
    });
    expect(remoteTypeLabel("pcloud")).toBe("pCloud");

    expect(importedRemoteForm("ftp", "old", { host: "h" })).toBeNull();
    expect(importedRemoteForm("", "old", null)).toBeNull();
  });

  it("the differs text for an OAuth remote names no account and no client ID", () => {
    const config = { clientId: "client-id-in-the-file", tenant: "contoso.onmicrosoft.com", account: "someone@contoso.com", driveType: "business" };
    for (const type of ["gdrive", "onedrive"]) {
      const view = remoteRowView({ name: "work", type, status: "present_differs", config });
      expect(view.status).toBe("Here, but connected to another account or client");
      expect(view.canAdd).toBe(false);
      const all = [view.status, ...view.notes].join(" ");
      for (const value of Object.values(config)) expect(all).not.toContain(value);
    }
    // The form types: what differs in words, never a value.
    const s3 = remoteRowView({ name: "archive", type: "s3", status: "present_differs", config: S3_CONFIG });
    expect(s3.status).toBe("Here, but another server or folder");
    for (const value of Object.values(S3_CONFIG)) if (typeof value === "string") expect(s3.status).not.toContain(value);
    // Another type here under that name.
    expect(remoteStatusText({ name: "archive", type: "s3", status: "present_differs", config: S3_CONFIG }, "webdav")).toBe(
      "Here, but another type of remote (WebDAV)",
    );
    expect(remoteStatusText({ name: "archive", type: "s3", status: "present", config: S3_CONFIG })).toBe("Here");
  });

  it("a missing remote whose config is null still offers the form, empty, with the warning", () => {
    for (const type of ["s3", "webdav", "sftp"] as const) {
      const view = remoteRowView({ name: "lost", type, status: "missing", config: null });
      expect(view.status).toBe("Missing");
      expect(view.canAdd).toBe(true);
      expect(view.notes).toEqual([NO_CONFIG_NOTE, ADD_THEN_CHOOSE_AGAIN]);
      // Nothing in the file: "Encode special names" counts as off.
      expect(importedRemoteForm(type, "lost", null)).toEqual({
        kind: "form",
        draft: { ...emptyDraft(type), name: "lost", s3: { ...emptyDraft(type).s3, encodeNames: false } },
      });
    }
    const drive = remoteRowView({ name: "lost", type: "gdrive", status: "missing", config: null });
    expect(drive.canAdd).toBe(true);
    expect(drive.notes).toEqual([NO_CONFIG_NOTE, CONNECT_THEN_CHOOSE_AGAIN]);
    expect(importedRemoteForm("gdrive", "lost", null)).toEqual({ kind: "connect", draft: { ...emptyOAuthDraft("gdrive"), name: "lost", encodeNames: false } });
  });

  it("a missing connected remote says to choose the file again after connecting; an unknown type is added by hand", () => {
    expect(remoteRowView({ name: "od", type: "onedrive", status: "missing", config: { clientId: "c", tenant: "consumers" } })).toEqual({
      status: "Missing",
      tone: "warn",
      canAdd: true,
      notes: [CONNECT_THEN_CHOOSE_AGAIN],
    });
    expect(remoteRowView({ name: "old", type: "ftp", status: "missing", config: null })).toEqual({
      status: "Missing",
      tone: "warn",
      canAdd: false,
      notes: [ADD_BY_HAND],
    });
  });

  it("jobStatusText says what happens to each job, with the server's reason", () => {
    expect(jobStatusText(job(0, "create"))).toBe("Will be created, switched off");
    expect(jobStatusText(job(0, "already_there"))).toBe("Already here");
    expect(jobStatusText(job(0, "name_taken", "another job already has this name"))).toBe("Not created: another job already has this name");
    expect(jobStatusText(job(0, "blocked_remote", "the destination remote is not in this deployment"))).toBe(
      "Waiting: the destination remote is not in this deployment",
    );
    expect(jobStatusText(job(0, "invalid", "the file names this job twice"))).toBe("Not valid: the file names this job twice");
    expect(jobStatusText(job(0, "invalid"))).toBe("Not valid: the job cannot be created");
  });

  it("resultSummary names the switched-off jobs, or that nothing was created", () => {
    expect(resultSummary({ created: [{ index: 0, id: "j1", name: "a" }, { index: 1, id: "j2", name: "b" }], skipped: [] })).toBe(
      "Created 2 jobs. Imported jobs are switched off and have mirror deletions off: review and enable them.",
    );
    expect(resultSummary({ created: [], skipped: [job(0, "name_taken")] })).toBe("No job was created.");
  });
});

describe("apply failures", () => {
  it("a 409 import_changed plans again; a 500, a lost answer or an unreadable 200 may have created jobs", () => {
    expect(applyFailure(409, "import_changed", "the settings here changed")).toEqual({ text: IMPORT_CHANGED, replan: true });
    expect(applyFailure(500, "internal", "internal error")).toEqual({ text: APPLY_UNCERTAIN, replan: false });
    expect(applyFailure(0, "network", "Could not reach the app")).toEqual({ text: APPLY_UNCERTAIN, replan: false });
    expect(applyFailure(200, "bad_response", "The app sent an unexpected answer — reload the page")).toEqual({
      text: APPLY_UNCERTAIN,
      replan: false,
    });
    expect(APPLY_UNCERTAIN).toContain("some jobs may have been created");
    expect(APPLY_UNCERTAIN.toLowerCase()).toContain("plan again");
    expect(applyFailure(400, "invalid_settings_file", "Jobs[0].name must be …")).toEqual({ text: "Jobs[0].name must be …", replan: false });
  });
});

describe("history.state hand-over to the Remotes page", () => {
  it("round-trips a remote of the file and refuses anything malformed", () => {
    const remote = { type: "s3", name: "archive", config: S3_CONFIG };
    const state = structuredClone(importNavigationState(remote));
    expect(importedRemoteFromState(state)).toEqual(remote);
    expect(importedRemoteFromState(importNavigationState({ type: "gdrive", name: "d", config: null }))).toEqual({
      type: "gdrive",
      name: "d",
      config: null,
    });

    expect(importedRemoteFromState(null)).toBeNull();
    expect(importedRemoteFromState({})).toBeNull();
    expect(importedRemoteFromState({ importRemote: { type: "ftp", name: "x", config: null } })).toBeNull();
    expect(importedRemoteFromState({ importRemote: { type: "s3", name: "", config: null } })).toBeNull();
    expect(importedRemoteFromState({ importRemote: { type: "s3", name: "x", config: { nested: { a: 1 } } } })).toBeNull();
    expect(importedRemoteFromState({ importRemote: { type: "s3", name: "x", config: [] } })).toBeNull();
    expect(importedRemoteFromState({ importRemote: { type: "s3", name: "x" } })).toBeNull();
    // Refused for its key alone: the value is a scalar any other field may hold.
    expect(importedRemoteFromState(JSON.parse('{"importRemote":{"type":"s3","name":"x","config":{"bucket":"b"}}}'))).not.toBeNull();
    expect(importedRemoteFromState(JSON.parse('{"importRemote":{"type":"s3","name":"x","config":{"__proto__":1}}}'))).toBeNull();
  });
});

describe("about", () => {
  it("names the version, the ECS1 format version and the chunk size", () => {
    expect(aboutLine({ version: "0.1.0", formatVersion: 1, chunkSize: 1024 * 1024 })).toBe(
      "StorageRelay 0.1.0 · file format ECS1 v1 · 1 MiB chunks",
    );
    expect(aboutLine({ version: "0.2.0", formatVersion: 2, chunkSize: 64 * 1024 })).toBe(
      "StorageRelay 0.2.0 · file format ECS1 v2 · 64 KiB chunks",
    );
  });
});

describe("the connect flag (a connect from a settings file, across the provider's sign-in)", () => {
  /** An in-memory Storage stand-in. */
  const memory = (): FlagStore & { data: Map<string, string> } => {
    const data = new Map<string, string>();
    return {
      data,
      getItem: (k) => data.get(k) ?? null,
      setItem: (k, v) => void data.set(k, v),
      removeItem: (k) => void data.delete(k),
    };
  };
  const T0 = 1_800_000_000_000;

  it("holds only a constant and the time, and a connected return reads it once", () => {
    const store = memory();
    markImportConnect(store, T0);
    const raw = store.data.get(IMPORT_CONNECT_KEY)!;
    expect(Object.keys(JSON.parse(raw) as object).sort()).toEqual(["at", "m"]);
    expect((JSON.parse(raw) as { at: number }).at).toBe(T0);
    expect(takeImportConnect(store, "connected", T0 + 60_000)).toBe(true);
    expect(store.data.has(IMPORT_CONNECT_KEY)).toBe(false);
    expect(takeImportConnect(store, "connected", T0 + 60_000)).toBe(false);
  });

  it("an error keeps a fresh flag for the next attempt; a stale or malformed one is void and cleared", () => {
    const store = memory();
    markImportConnect(store, T0);
    expect(takeImportConnect(store, "error", T0 + 1000)).toBe(false);
    expect(store.data.has(IMPORT_CONNECT_KEY)).toBe(true);
    expect(takeImportConnect(store, "connected", T0 + 2000)).toBe(true);

    markImportConnect(store, T0);
    expect(takeImportConnect(store, "connected", T0 + IMPORT_CONNECT_TTL_MS + 1)).toBe(false);
    expect(store.data.has(IMPORT_CONNECT_KEY)).toBe(false);

    markImportConnect(store, T0);
    expect(takeImportConnect(store, "error", T0 + IMPORT_CONNECT_TTL_MS + 1)).toBe(false);
    expect(store.data.has(IMPORT_CONNECT_KEY)).toBe(false);

    for (const bad of ["not json", "null", '{"m":"other","at":1}', '{"m":"settings-import-connect","at":"1"}']) {
      store.data.set(IMPORT_CONNECT_KEY, bad);
      expect(takeImportConnect(store, "connected", T0)).toBe(false);
      expect(store.data.has(IMPORT_CONNECT_KEY)).toBe(false);
    }
    // A time in the future (another clock) is not fresh.
    markImportConnect(store, T0 + 10_000);
    expect(takeImportConnect(store, "connected", T0)).toBe(false);
    expect(takeImportConnect(memory(), "connected", T0)).toBe(false);
  });

  it("never throws when storage is missing or every access throws", () => {
    const throwing: FlagStore = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    };
    expect(() => markImportConnect(throwing, T0)).not.toThrow();
    expect(takeImportConnect(throwing, "connected", T0)).toBe(false);
    expect(() => markImportConnect(null, T0)).not.toThrow();
    expect(takeImportConnect(null, "error", T0)).toBe(false);
    // Reading works, removing throws: still an answer, no exception.
    const store = memory();
    markImportConnect(store, T0);
    expect(takeImportConnect({ ...store, removeItem: throwing.removeItem }, "connected", T0)).toBe(true);
  });
});
