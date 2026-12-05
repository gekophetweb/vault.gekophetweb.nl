import type { ReactNode } from "react";

export function Brand() {
  return (
    <span className="brand">
      <svg viewBox="0 0 32 32" aria-hidden="true" className="brand-mark">
        <rect className="brand-tile" width="32" height="32" rx="8" />
        <path className="brand-shackle" d="M11 14v-2.5a5 5 0 0 1 10 0V14" />
        <rect className="brand-body" x="7" y="14" width="18" height="12" rx="3" />
        <circle cx="11.5" cy="20" r="1.8" />
        <circle cx="16" cy="20" r="1.8" />
        <circle cx="20.5" cy="20" r="1.8" />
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
