import type { ComponentProps } from "react";

/**
 * One whole-number or decimal box that never snaps its value (BOS-3679). It is a text box with a numeric keypad
 * (`inputMode="decimal"`, so phones open one), so every keystroke stays as typed: an empty or partial value is kept
 * while editing and validated by the caller on save. A `type="number"` box was the bug: Chromium and WebKit fire a
 * spinner step on a phone's keyboard, and a controlled number value re-rounded and refilled it (80 -> 100, empty -> 80).
 * No `pattern` and no step: any number the caller accepts can be typed.
 */
export function NumberField({
  value,
  onChange,
  ...rest
}: {
  value: string;
  onChange: (next: string) => void;
} & Omit<ComponentProps<"input">, "type" | "value" | "onChange" | "inputMode" | "pattern" | "step" | "min" | "max">) {
  return <input {...rest} type="text" inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value)} />;
}

/**
 * Read a box that may hold an empty or a typed number (BOS-3679). A phone keypad can offer a comma as the decimal
 * point, so a comma becomes a full stop (the way most people write decimals) instead of `Number()` turning it into NaN
 * and the save quietly sending null. Returns `undefined` when the text is not a number at all, so the caller can say
 * why instead of saving nothing.
 */
export function readNumber(text: string): number | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  return Number(trimmed.replace(",", "."));
}

/**
 * The inline message under a number box whose text is not a value the caller accepts (BOS-3679). It is `role="alert"`
 * so a screen reader reads it, and it sits under the box the way the hold percentage box's does. `problem` is the
 * caller's own wording; `null` renders nothing.
 */
export function NumberFieldProblem({ id, problem }: { id: string; problem: string | null }) {
  if (!problem) return null;
  return (
    <span id={id} role="alert" className="error" style={{ fontSize: 12 }}>
      {problem}
    </span>
  );
}
