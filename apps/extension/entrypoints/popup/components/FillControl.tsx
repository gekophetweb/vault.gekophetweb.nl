import { useState } from "react";
import { send, type FillResult, type ItemRow } from "../../../src/messages";
import { describeError } from "../errors";

type Phase =
  | { kind: "idle" }
  | { kind: "busy" }
  | { kind: "ask"; itemSite: string; tabSite: string }
  | { kind: "message"; text: string };

const MESSAGES = {
  no_form: "No login form found on this page",
  not_web: "This page can't be filled.",
  wrong_site: "The page changed. Try again.",
} as const;

/**
 * The Fill button with its answers: the site question (with Fill / Cancel), a short message, or
 * closing the popup on success. Render it only when the tab is a web page (`tabId` known).
 */
export function FillControl({ row, tabId }: { row: ItemRow; tabId: number }) {
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });

  async function run(confirmedSite: string | null) {
    setPhase({ kind: "busy" });
    try {
      const result = await send<FillResult>({
        type: "fill",
        id: row.id,
        vault: row.vault,
        tabId,
        confirmed: confirmedSite !== null,
        ...(confirmedSite !== null ? { site: confirmedSite } : {}),
      });
      if (result.filled) {
        window.close();
        setPhase({ kind: "idle" });
      } else if (result.reason === "needs_confirm") {
        setPhase({ kind: "ask", itemSite: result.itemSite, tabSite: result.tabSite });
      } else {
        setPhase({ kind: "message", text: MESSAGES[result.reason] });
      }
    } catch (e) {
      setPhase({ kind: "message", text: describeError(e) });
    }
  }

  return (
    <>
      <button
        type="button"
        className="btn btn-small btn-primary"
        aria-label={`Fill ${row.payload.name}`}
        disabled={phase.kind === "busy"}
        onClick={() => void run(null)}
      >
        Fill
      </button>
      {phase.kind === "ask" && (
        <div className="fill-ask" role="alertdialog" aria-label="Fill into another site?">
          <p>{`This item is for ${phase.itemSite}. Fill it into ${phase.tabSite}?`}</p>
          <button type="button" className="btn btn-small btn-primary" onClick={() => void run(phase.tabSite)}>
            Fill
          </button>
          <button type="button" className="btn btn-small" onClick={() => setPhase({ kind: "idle" })}>
            Cancel
          </button>
        </div>
      )}
      {phase.kind === "message" && (
        <p className="fill-message" role="status">
          {phase.text}
        </p>
      )}
    </>
  );
}
