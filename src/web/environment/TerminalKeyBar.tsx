import { t } from "../i18n";

interface KeySpec {
  label: string;
  data: string;
  aria?: string;
}

const KEYS: readonly KeySpec[] = [
  { label: "Esc", data: "\x1b" },
  { label: "Tab", data: "\t" },
  { label: "^C", data: "\x03", aria: "Ctrl+C" },
  { label: "^D", data: "\x04", aria: "Ctrl+D" },
  { label: "^Z", data: "\x1a", aria: "Ctrl+Z" },
  { label: "^L", data: "\x0c", aria: "Ctrl+L" },
  { label: "↑", data: "\x1b[A", aria: "Up" },
  { label: "↓", data: "\x1b[B", aria: "Down" },
  { label: "←", data: "\x1b[D", aria: "Left" },
  { label: "→", data: "\x1b[C", aria: "Right" },
  { label: "|", data: "|" },
  { label: "/", data: "/" },
  { label: "~", data: "~" },
  { label: "-", data: "-" },
];

/** Compact touch accessory bar rendered below interactive terminals on phones/tablets. */
export function TerminalKeyBar({ onSend, onPaste }: { onSend: (data: string) => void; onPaste: () => void }) {
  return <div className="jv-term-keybar" role="toolbar" aria-label={t("terminal.mobileKeyBar")}>
    {KEYS.map(key => (
      <button
        key={key.label}
        type="button"
        className="jv-term-key"
        aria-label={key.aria ?? key.label}
        onMouseDown={e => e.preventDefault()}
        onClick={() => onSend(key.data)}
      >{key.label}</button>
    ))}
    <button
      type="button"
      className="jv-term-key"
      onMouseDown={e => e.preventDefault()}
      onClick={onPaste}
    >{t("terminal.pasteAction")}</button>
  </div>;
}
