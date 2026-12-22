import { describe, expect, it } from "vitest";
import { escapeHtml, syncNotice } from "../public/format.js";

describe("escapeHtml", () => {
  it("escapes HTML delimiters and both quote styles", () => {
    expect(escapeHtml(`<a title="x" data-k='y'>&</a>`)).toBe(
      "&lt;a title=&quot;x&quot; data-k=&#39;y&#39;&gt;&amp;&lt;/a&gt;",
    );
  });
});

describe("sync messages", () => {
  const upgrade = "Reconciliation required after upgrade.";

  it("welcomes a new install instead of reporting a failure", () => {
    expect(syncNotice({ last_sync_error: upgrade, last_full_sync_at: null }, false).type).toBe("info");
    expect(syncNotice({ last_sync_error: null, last_full_sync_at: null }, false).type).toBe("info");
  });

  it("treats catching up as progress", () => {
    const sync = { last_sync_error: "Catching up on Mercury history. Sync again before funding.", last_full_sync_at: null };
    expect(syncNotice(sync, true)).toMatchObject({ status: "Catching up", type: "info" });
  });

  it("still reports real failures, even before the first full sync", () => {
    const failed = "Reconciliation failed. Sync again before funding.";
    expect(syncNotice({ last_sync_error: failed, last_full_sync_at: null }, false).type).toBe("error");
    expect(syncNotice({ last_sync_error: upgrade, last_full_sync_at: null }, true).type).toBe("error");
    expect(syncNotice({ last_sync_error: null, last_full_sync_at: "2026-12-22T00:00:00Z" }, true)).toBeNull();
  });
});
