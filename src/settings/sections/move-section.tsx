import { useState } from "react";
import { useAlive } from "pwa-kit/alive";
import { localDay } from "@/core/local-day";
import { useSayIfLeft } from "@/hooks/use-save";
import { ownWords } from "@/core/own-words";
import { packCounts, packPhone, type PackCounts } from "@/move/pack";
import { turnNotifyOff } from "@/move/notify-off";
import { UnpackFile, UnpackedNote } from "@/move/unpack-file";
import { downloadAsFile } from "@/services/export-service";
import { ErrorNote, OUTLINE_BUTTON_CLASS, SectionCard, SectionNote, SuccessNote } from "../parts";

/** Packs this phone, saves the file (once), then drops this address's push. */
async function packAndSave() {
  const pack = await packPhone();
  const day = localDay(new Date(pack.when));
  downloadAsFile(JSON.stringify(pack), `tradetracker-move-${day}.json`, "application/json");
  const off = await turnNotifyOff();
  return { pack, off };
}

const STILL_PINGS = "This phone may still ping from the old address: notifications could not be turned off.";

/** The notice's Try again for that warning: it turns them off and nothing else. */
async function turnOffAgain() {
  if (!(await turnNotifyOff())) throw new Error("Notifications could not be turned off.");
}

/** Where the app lives from now on: the line after a pack says to open it and Unpack. */
const NEW_ADDRESS = "https://trade.allmymind.org";

function countsLine(c: PackCounts): string {
  return `Packed: ${c.stores} stores, ${c.items} items, ${c.trips} trips, ${c.priceHistory} prices, ${c.photos} photos. Open ${NEW_ADDRESS} and Unpack.`;
}

export function MoveSection() {
  const alive = useAlive();
  const sayIfLeft = useSayIfLeft();
  const [packing, setPacking] = useState(false);
  const [packed, setPacked] = useState<PackCounts | null>(null);
  const [notifyKept, setNotifyKept] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** The pack again, from the notice: there is no page to draw the ping warning on, so it is a notice of its own. */
  async function packAfterLeaving() {
    const { off } = await packAndSave();
    if (!off) sayIfLeft(undefined, STILL_PINGS, turnOffAgain);
  }

  async function handlePack() {
    setPacking(true);
    setError(null);
    setPacked(null);
    setNotifyKept(false);
    try {
      const { pack, off } = await packAndSave();
      if (!off && sayIfLeft(undefined, STILL_PINGS, turnOffAgain)) return;
      if (!alive()) return;
      setPacked(packCounts(pack));
      setNotifyKept(!off);
    } catch (err) {
      console.error(err);
      if (!sayIfLeft(err, "This phone was not packed.", packAfterLeaving)) setError(ownWords(err, "This phone could not be packed."));
    } finally {
      if (alive()) setPacking(false);
    }
  }

  return (
    <SectionCard title="Move">
      <SectionNote>
        Moving to a new address? Pack up this phone into one file with everything it holds: every store, item, trip, price and photo, and the
        key, the licence and YNAB with them. Nothing on this phone is deleted. The fingerprint and notifications are set again at the new address.
      </SectionNote>
      <button
        type="button"
        disabled={packing}
        onClick={() => void handlePack()}
        className={`w-full min-h-[44px] disabled:opacity-50 ${OUTLINE_BUTTON_CLASS}`}
      >
        {packing ? "Packing…" : "Pack up this phone"}
      </button>
      {packed && <SuccessNote>{countsLine(packed)}</SuccessNote>}
      {packed && notifyKept && (
        <ErrorNote>The browser could not turn notifications off here, so this phone may still ping from the old address.</ErrorNote>
      )}
      {error && <ErrorNote>{error}</ErrorNote>}
      <UnpackedNote />
      <SectionNote>Moved here from the old address? Pick the file it packed. It replaces everything on this phone with what the file holds.</SectionNote>
      <UnpackFile
        trigger={(open, busy) => (
          <button type="button" disabled={busy} onClick={open} className={`w-full min-h-[44px] disabled:opacity-50 ${OUTLINE_BUTTON_CLASS}`}>
            {busy ? "Unpacking…" : "Unpack from a file"}
          </button>
        )}
      />
    </SectionCard>
  );
}
