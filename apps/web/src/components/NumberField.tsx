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
