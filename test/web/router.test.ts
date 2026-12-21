import { describe, expect, it } from "vitest";
import { parseRoute } from "../../web/src/router.js";

describe("parseRoute", () => {
  it("maps the SPA's paths, with or without a trailing slash", () => {
    expect(parseRoute("/")).toEqual({ page: "setup" });
    expect(parseRoute("/remotes")).toEqual({ page: "remotes" });
    expect(parseRoute("/remotes/")).toEqual({ page: "remotes" });
    expect(parseRoute("/jobs")).toEqual({ page: "jobs" });
    expect(parseRoute("/jobs/new")).toEqual({ page: "job" });
    expect(parseRoute("/jobs/j%2F1/")).toEqual({ page: "job", id: "j/1" });
    expect(parseRoute("/runs")).toEqual({ page: "runs" });
    expect(parseRoute("/runs/abc%2Fdef")).toEqual({ page: "runs", id: "abc/def" });
    expect(parseRoute("/settings")).toEqual({ page: "settings" });
  });

  it("parseRoute: /browse, /browse/job/<id>, /browse/remote/<id>; a path after them is not_found", () => {
    expect(parseRoute("/browse")).toEqual({ page: "browse" });
    expect(parseRoute("/browse/")).toEqual({ page: "browse" });
    expect(parseRoute("/browse/job/j%2F1")).toEqual({ page: "browse", scope: "job", id: "j/1" });
    expect(parseRoute("/browse/remote/r1/")).toEqual({ page: "browse", scope: "remote", id: "r1" });
    // No folder path in any URL: anything after the id is another address.
    expect(parseRoute("/browse/job/j1/photos")).toEqual({ page: "not_found" });
    expect(parseRoute("/browse/remote/r1/a/b")).toEqual({ page: "not_found" });
    expect(parseRoute("/browse/job")).toEqual({ page: "not_found" });
    expect(parseRoute("/browse/other/x")).toEqual({ page: "not_found" });
    expect(parseRoute("/browse/remote/%E0%A4")).toEqual({ page: "not_found" });
  });

  it("anything else is not_found", () => {
    expect(parseRoute("/remotes/x")).toEqual({ page: "not_found" });
    expect(parseRoute("/runs/a/b")).toEqual({ page: "not_found" });
    expect(parseRoute("/jobs/a/b")).toEqual({ page: "not_found" });
    expect(parseRoute("/jobs/%E0%A4")).toEqual({ page: "not_found" });
    expect(parseRoute("/api/remotes")).toEqual({ page: "not_found" });
    expect(parseRoute("/runs/%E0%A4")).toEqual({ page: "not_found" });
  });
});
