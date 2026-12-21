/**
 * The banner above every page naming the remotes that need a reconnect (email notifications v1,
 * Task 2, R14): asks `GET /api/remotes/attention` on mount and whenever the path changes, not on a
 * timer. A failed fetch shows nothing (the pages say what failed). The status region is always
 * mounted, so a banner that appears is announced; between pages the last answer stays until the
 * next one, so an unchanged banner is not announced again. The existing warn alert; no new colour.
 */
import { useEffect, useState } from "react";
import { attentionEntries, bannerText } from "../access-warnings.js";
import { remotesAttention } from "../api.js";
import { Link } from "../router.js";

export function AttentionBanner({ path }: { path: string }) {
  const [remotes, setRemotes] = useState<{ name: string }[]>([]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: path is the trigger: the list is asked again on every page change
  useEffect(() => {
    let current = true;
    remotesAttention().then(
      (answer) => {
        // Only entries with a string name are kept: a malformed answer never breaks the app (the
        // banner sits outside the page's error boundary).
        if (current) setRemotes(attentionEntries(answer));
      },
      () => {
        if (current) setRemotes([]);
      },
    );
    return () => {
      current = false;
    };
  }, [path]);

  const text = bannerText(remotes);
  return (
    <div role="status" className="live">
      {text !== null && (
        <p className="alert alert-warn attention-banner">
          {text} <Link to="/remotes">Open Remotes</Link>
        </p>
      )}
    </div>
  );
}
