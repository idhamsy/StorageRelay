/**
 * Settings → Notifications (email notifications v1, Task 3): the status line (On, Off, or the
 * missing binding's hint), the To and From addresses with Save, "Send a test email" (enabled once
 * both are saved and the Worker has the binding), the result of the last test on this page, the
 * last failed send with its hint and time, how many queued emails could not be sent since the last
 * email sent (the server's count), and what Cloudflare needs.
 *
 * The checks are the API's (notify-form.ts validateNotify); an invalid field gets the focus, as in
 * the other forms. Values are sent trimmed; both empty turns notifications off. Server texts and
 * codes are React text, never HTML.
 */
import { useEffect, useId, useRef, useState } from "react";
import { getNotifications, type NotificationSettings, saveNotifications, sendTestEmail } from "../api.js";
import { BINDING_MISSING, failedText, notifyStatus, type NotifyErrors, sendErrorHint, validateNotify } from "../notify-form.js";
import { browserZone, formatWhen } from "../schedule.js";
import { useFocusAfterRender } from "../use-focus.js";
import { messageOf } from "./ui.js";

const FROM_HINT =
  "An address on a domain of this Cloudflare account with Email Routing turned on or onboarded under Email Sending, for example storagerelay@your-domain";
const SETUP_TEXT =
  "Cloudflare needs: a domain on this account; the send_email line in wrangler.jsonc; and either Email Routing turned on with your To address confirmed under Destination addresses (Cloudflare emails a link once), or the domain onboarded under Email Sending, which sends to any address.";

type Notice = { tone: "ok" | "warn" | "error"; text: string };

/**
 * The card's id: every notification email ends with a link to <app>/settings#notifications
 * (src/notify/texts.ts footer; Gate B of the Dropbox plan, FINDING 11). Settings scrolls to it.
 */
export const NOTIFICATIONS_ANCHOR = "notifications";

const alertClass = (tone: Notice["tone"]) => `alert alert-${tone}`;

export function NotificationsCard(props: { signedInEmail: string | null }) {
  const id = useId();
  const [view, setView] = useState<NotificationSettings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [to, setTo] = useState("");
  const [from, setFrom] = useState("");
  const [errors, setErrors] = useState<NotifyErrors>({});
  const [saving, setSaving] = useState(false);
  const [saveNotice, setSaveNotice] = useState<Notice | null>(null);
  const [testing, setTesting] = useState(false);
  const [testNotice, setTestNotice] = useState<Notice | null>(null);
  const savingRef = useRef(false);
  const testingRef = useRef(false);
  const toRef = useRef<HTMLInputElement>(null);
  const fromRef = useRef<HTMLInputElement>(null);
  const focusAfterRender = useFocusAfterRender();

  /** Shows a view from the server, and its addresses in the fields. */
  const show = (v: NotificationSettings) => {
    setView(v);
    setTo(v.to ?? "");
    setFrom(v.from ?? "");
  };

  useEffect(() => {
    let live = true;
    getNotifications().then(
      (v) => {
        if (!live) return;
        setView(v);
        setTo(v.to ?? "");
        setFrom(v.from ?? "");
      },
      (err: unknown) => live && setLoadError(messageOf(err)),
    );
    return () => {
      live = false;
    };
  }, []);

  const save = async () => {
    if (savingRef.current) return;
    setSaveNotice(null);
    const errs = validateNotify(to, from);
    setErrors(errs);
    if (errs.to !== undefined || errs.from !== undefined) {
      focusAfterRender(() => (errs.to !== undefined ? toRef.current : fromRef.current));
      return;
    }
    savingRef.current = true;
    setSaving(true);
    try {
      const v = await saveNotifications(to.trim(), from.trim());
      show(v);
      setTestNotice(null);
      setSaveNotice({ tone: "ok", text: v.to === null ? "Saved. Notifications are off." : "Saved." });
    } catch (err) {
      setSaveNotice({ tone: "error", text: messageOf(err) });
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const test = async () => {
    if (testingRef.current) return;
    testingRef.current = true;
    setTesting(true);
    setTestNotice(null);
    try {
      const result = await sendTestEmail();
      if (result.ok) setTestNotice({ tone: "ok", text: "Test email sent. Check the To address's inbox, and its spam folder the first time." });
      else if (result.code === BINDING_MISSING) {
        // The binding went away since the page loaded: the status line says so, with its hint
        // (shown once; the server does not store this code as the last error either).
        setView((v) => (v === null ? v : { ...v, binding: false, on: false }));
        setTestNotice({ tone: "error", text: "The test email was not sent." });
      } else setTestNotice({ tone: "error", text: `The test email was not sent. ${sendErrorHint(result.code)}` });
    } catch (err) {
      // 409 notifications_off, 429 too_soon: the server's sentence.
      setTestNotice({ tone: "error", text: messageOf(err) });
    } finally {
      testingRef.current = false;
      setTesting(false);
    }
    // The last error and the last sent time changed (a failed reload keeps what is shown).
    getNotifications().then(setView, () => undefined);
  };

  const titleId = `${id}-title`;
  const toId = `${id}-to`;
  const fromId = `${id}-from`;
  const saved = view !== null && to.trim() === (view.to ?? "") && from.trim() === (view.from ?? "");
  const canTest = view?.on === true && saved;
  const failed = view === null ? null : failedText(view.failed);
  const zone = browserZone();

  return (
    <section id={NOTIFICATIONS_ANCHOR} aria-labelledby={titleId} className="editor-card">
      <h2 id={titleId} tabIndex={-1} className="editor-card-title">
        Notifications
      </h2>
      {loadError !== null && <p className="alert alert-error">{loadError}</p>}
      {view === null && loadError === null && <p className="muted">Loading…</p>}
      {view !== null && (
        <>
          {view.binding ? (
            <p>
              Email notifications: <strong>{notifyStatus(view)}</strong>
            </p>
          ) : (
            <p className="alert alert-warn">{notifyStatus(view)}</p>
          )}

          <form
            className="form-stack"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <div className={errors.to === undefined ? "field" : "field field-invalid"}>
              <label htmlFor={toId}>To</label>
              <input
                id={toId}
                ref={toRef}
                type="email"
                value={to}
                onChange={(e) => {
                  setTo(e.target.value);
                  setErrors((e) => (e.from === undefined ? {} : { from: e.from }));
                }}
                placeholder={props.signedInEmail ?? "you@example.com"}
                autoComplete="email"
                spellCheck={false}
                maxLength={254}
                aria-invalid={errors.to !== undefined}
                aria-describedby={errors.to === undefined ? undefined : `${toId}-error`}
              />
              {errors.to !== undefined && (
                <p className="field-error" id={`${toId}-error`}>
                  {errors.to}
                </p>
              )}
            </div>
            <div className={errors.from === undefined ? "field" : "field field-invalid"}>
              <label htmlFor={fromId}>From</label>
              <input
                id={fromId}
                ref={fromRef}
                type="email"
                value={from}
                onChange={(e) => {
                  setFrom(e.target.value);
                  setErrors((e) => (e.to === undefined ? {} : { to: e.to }));
                }}
                autoComplete="off"
                spellCheck={false}
                maxLength={254}
                aria-invalid={errors.from !== undefined}
                aria-describedby={[`${fromId}-hint`, errors.from === undefined ? "" : `${fromId}-error`].filter(Boolean).join(" ")}
              />
              <p className="hint" id={`${fromId}-hint`}>
                {FROM_HINT}
              </p>
              {errors.from !== undefined && (
                <p className="field-error" id={`${fromId}-error`}>
                  {errors.from}
                </p>
              )}
            </div>
            <div className="actions">
              <button type="submit" className="button button-primary" aria-disabled={saving}>
                {saving ? "Saving…" : "Save"}
              </button>
              {/* disabled until saved and on; aria-disabled while sending, so the focus stays on it. */}
              <button
                type="button"
                className="button"
                disabled={!canTest}
                aria-disabled={testing}
                onClick={() => void test()}
              >
                {testing ? "Sending…" : "Send a test email"}
              </button>
            </div>
          </form>

          <div aria-live="polite" className="live">
            {saveNotice !== null && <p className={alertClass(saveNotice.tone)}>{saveNotice.text}</p>}
            {testNotice !== null && <p className={alertClass(testNotice.tone)}>{testNotice.text}</p>}
          </div>
          {/* binding_missing is the status line's (never stored by this build; skipped if an older one did). */}
          {view.lastError !== null && view.lastError.code !== BINDING_MISSING && (
            <p className="alert alert-warn">
              Last failed send, {formatWhen(view.lastError.at, Date.now(), zone)}: {sendErrorHint(view.lastError.code)}
            </p>
          )}
          {failed !== null && <p className="alert alert-warn">{failed}.</p>}
          {view.lastSentAt !== null && <p className="muted small">Last email sent {formatWhen(view.lastSentAt, Date.now(), zone)}.</p>}
          <p className="muted small">{SETUP_TEXT}</p>
        </>
      )}
    </section>
  );
}
