import type { ReactNode } from "react";

export function Brand() {
  return (
    <span className="brand">
      <svg viewBox="0 0 32 32" aria-hidden="true" className="brand-mark">
        <rect width="32" height="32" rx="8" />
        <circle cx="16" cy="16" r="8" />
        <rect x="15" y="9" width="2" height="7" rx="1" />
      </svg>
      Vault
    </span>
  );
}

/** The frame for sign-in, sign-up, unlock and recovery screens. */
export function AuthShell({ title, lead, children }: { title: string; lead?: ReactNode; children: ReactNode }) {
  return (
    <div className="auth">
      <header className="auth-top">
        <Brand />
      </header>
      <main className="auth-card">
        <h1>{title}</h1>
        {lead && <p className="lead">{lead}</p>}
        {children}
      </main>
      <footer className="auth-foot">
        End-to-end encrypted. Your master password never leaves this device.
      </footer>
    </div>
  );
}

export function FormError({ error }: { error: string | null }) {
  return error ? (
    <p className="form-error" role="alert">
      {error}
    </p>
  ) : null;
}
