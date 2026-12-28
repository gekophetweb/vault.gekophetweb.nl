import { useId } from "react";
import { VaultError } from "@vault/core";
import { KEY_WENT_BACK, OLD_PASSWORD_NEEDED, type KeyChangeAnswer } from "@vault/vault-client";
import { SecretInput } from "./SecretInput";

export type KeyQuestion = "older_key" | "old_password";

/** The question a sign-in stopped on because the account key changed, or null for any other error. */
export function keyQuestionOf(e: unknown): KeyQuestion | null {
  if (!(e instanceof VaultError)) return null;
  return e.code === KEY_WENT_BACK ? "older_key" : e.code === OLD_PASSWORD_NEEDED ? "old_password" : null;
}

/** Asks what `question` needs; the answer goes with the next sign-in. The error shown above it says why. */
export function KeyChangeQuestion({
  question,
  answer,
  onChange,
}: {
  question: KeyQuestion;
  answer: KeyChangeAnswer;
  onChange: (a: KeyChangeAnswer) => void;
}) {
  const id = useId();
  if (question === "older_key") {
    return (
      <label className="check">
        <input type="checkbox" checked={answer.olderKey === true} onChange={(e) => onChange({ ...answer, olderKey: e.target.checked })} />
        I restored the server from a backup. Use that key.
      </label>
    );
  }
  return (
    <>
      <div className="field">
        <label htmlFor={`${id}-prev`}>Master password you used here before</label>
        <SecretInput
          id={`${id}-prev`}
          value={answer.previousPassword ?? ""}
          onChange={(previousPassword) => onChange({ ...answer, previousPassword })}
          autoComplete="off"
        />
      </div>
      <label className="check">
        <input type="checkbox" checked={answer.discardChanges === true} onChange={(e) => onChange({ ...answer, discardChanges: e.target.checked })} />
        I don't have it. Delete what this device kept from before.
      </label>
    </>
  );
}
