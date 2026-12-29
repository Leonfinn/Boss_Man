// BOS-5077: renders a shared hold sentence with `code` spans as inline code so a command can be copied.
export function HoldWords({ text }: { text: string }) {
  const parts = text.split(/(`[^`]+`)/g);
  return (
    <>
      {parts.map((part, i) =>
        part.startsWith("`") && part.endsWith("`") && part.length >= 2 ? <code key={i}>{part.slice(1, -1)}</code> : part,
      )}
    </>
  );
}
