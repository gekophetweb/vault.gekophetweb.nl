import { Component, type ReactNode } from "react";
import type { Session } from "../session";
import { SessionContext } from "../session-context";
import { AuthShell } from "./AuthShell";

/**
 * Shown when a page fails to draw. What a team member stores is drawn for everyone in the team, so a page that breaks
 * mustn't leave a blank screen with the vault open behind it: Lock stays within reach (security review 2026-12-23).
 */
export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  static override contextType = SessionContext;
  declare context: Session | null;
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    const session = this.context;
    return (
      <AuthShell title="This page stopped working" lead="Your items are safe. Go back to your vault, or lock it.">
        <div className="actions">
          <button type="button" className="btn btn-primary" onClick={() => window.location.assign("/vault")}>
            Back to My vault
          </button>
          {session?.state().phase === "unlocked" && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                session.lock();
                this.setState({ failed: false });
              }}
            >
              Lock
            </button>
          )}
        </div>
      </AuthShell>
    );
  }
}
