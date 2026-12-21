/**
 * Catches a render error below it and shows a short "something went wrong" view instead of an
 * empty page. Used twice: around each page (keyed by the path, so moving to another page tries
 * again and the menu keeps working) and around the whole app. Nothing about the error is shown:
 * it goes to the console only. Plain markup, so it is CSP-safe.
 */
import { Component, type ErrorInfo, type ReactNode } from "react";

interface Props {
  children: ReactNode;
  /** "page": inside the shell (the menu still works); "app": the whole screen. */
  scope: "page" | "app";
}

interface State {
  failed: boolean;
}

export class ErrorBoundary extends Component<Props, State> {
  override state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error("StorageRelay: a screen failed to render", error, info.componentStack);
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <section className={this.props.scope === "app" ? "page crash crash-app" : "page crash"}>
        <h1 tabIndex={-1}>Something went wrong</h1>
        <p className="alert alert-error" role="alert">
          This screen hit an unexpected error. Reload the page to try again; your jobs and runs are not affected.
        </p>
        <div className="actions">
          <button type="button" className="button button-primary" onClick={() => location.reload()}>
            Reload the page
          </button>
          {this.props.scope === "page" && (
            <a className="button button-tall" href="/jobs">
              Go to Jobs
            </a>
          )}
        </div>
      </section>
    );
  }
}
