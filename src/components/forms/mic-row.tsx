// A free-text box with voice-kit's MicField beside it (mw-mr4xgrw.76). This draws no microphone of its own: it only places the kit's
// mic, names it after the box and shows the kit's reason when a hold cannot be heard. The box stays the caller's input or textarea.
// With no speech support MicField draws nothing and the box takes the whole row, as it did before.
import { useState } from "react";
import type { ReactNode } from "react";
import { MicField } from "voice-kit/composer";

interface MicRowProps {
  /** what the box is called, for the mic's name: 'Hold to talk: Notes' */
  name: string;
  value: string;
  /** takes the box's text with the words heard added after it, as typing does */
  onChange: (text: string) => void;
  /** the box's own maxLength, which a value set from here would otherwise pass */
  maxLength?: number;
  disabled?: boolean;
  /** the box itself */
  children: ReactNode;
}

export function MicRow({ name, value, onChange, maxLength, disabled, children }: MicRowProps) {
  const [notice, setNotice] = useState<string>();
  return (
    <div className="space-y-1">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">{children}</div>
        <MicField
          value={value}
          onChange={(text) => onChange(text.slice(0, maxLength))}
          label={`Hold to talk: ${name}`}
          appName="Trade Tracker"
          disabled={disabled}
          onNotice={setNotice}
        />
      </div>
      {notice && (
        <p role="status" className="text-sm text-amber-700 dark:text-amber-400">
          {notice}
        </p>
      )}
    </div>
  );
}
