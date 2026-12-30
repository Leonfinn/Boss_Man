// Pasting or picking images and files for a text box. Each is uploaded straight away and kept as an
// attachment: ![name](/api/ticket-images/<id>) for a picture, [📎 name](...) for a file. It shows as a
// preview under the box, and the links go into the text only when it is sent. The pages show them and
// agents open them with open_attachment.
import { useRef, useState, type ClipboardEvent } from "react";
import { api } from "../api";

const MAX_BYTES = 10 * 1024 * 1024;

function base64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1] ?? "");
    r.onerror = () => reject(new Error("Couldn't read that file."));
    r.readAsDataURL(file);
  });
}

/** Plain-word error for a failed attachment upload, never blank. */
export function attachmentErrorMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message.trim() : typeof err === "string" ? err.trim() : "";
  return msg || "Couldn't attach that file. Try again.";
}

/** Uploads one picture or file to a company (and optional ticket) and returns its Markdown link. */
export async function uploadAttachmentFile(companyId: string | undefined, file: File, ticketId?: string): Promise<string> {
  if (!companyId) throw new Error("Can't attach a file yet: the company isn't loaded.");
  if (!file.size) throw new Error(`${file.name || "That file"} is empty, so it couldn't be attached.`);
  if (file.size > MAX_BYTES) throw new Error(`${file.name || "That file"} is over 10 MB.`);
  const r = await api<{ markdown?: string }>(`/api/companies/${companyId}/images`, {
    method: "POST",
    body: { data: await base64(file), ...(file.name ? { name: file.name } : {}), ...(ticketId ? { ticketId } : {}) },
  });
  if (!r?.markdown) throw new Error("Couldn't attach that file. Try again.");
  return r.markdown;
}

/**
 * One "Attach file" button with its own hidden file input (BOS-4967). Keeping the ref inside this
 * component guarantees that rendering multiple buttons on one page (such as several decision cards)
 * never makes one button click another card's file input.
 */
export function AttachFileButton({ busy, disabled = false, onFiles }: { busy: boolean; disabled?: boolean; onFiles: (files: File[]) => void }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button
        type="button"
        className="btn"
        disabled={busy || disabled}
        onClick={() => {
          if (!input.current) return;
          // Clearing before opening lets the owner pick the same file again after an error or removal.
          input.current.value = "";
          input.current.click();
        }}
        title="Or paste a screenshot into the text"
      >
        {busy ? "Attaching…" : "Attach file"}
      </button>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        aria-label="Choose files to attach"
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = "";
          if (files.length) onFiles(files);
        }}
      />
    </>
  );
}

/** The line a sent message carries for each attachment: the image's Markdown or the file's link. */
export const withImage = (text: string, markdown: string) => `${text}${text && !text.endsWith("\n") ? "\n" : ""}${markdown}\n`;

/** The text to send: what was typed, then a line for each attachment still attached, in the order attached. */
export function withAttachments(text: string, attachments: string[]) {
  return attachments.reduce((t, markdown) => withImage(t, markdown), text);
}

/** "![name](/api/ticket-images/<id>)" for a picture; the name is the part that shows. */
export function attachmentName(markdown: string) {
  return markdown.match(/^!?\[([^\]]*)\]/)?.[1] ?? "file";
}

/**
 * A box's attachments. `ticketId` is the ticket they belong to (absent: the company's); pass
 * `{ ticketIdOf }` when that differs from box to box (the decision cards, BOS-759).
 */
export function useImageAttach(companyId: string | undefined, ticketId?: string, opts: { ticketIdOf?: () => string | undefined } = {}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attached, setAttached] = useState<string[]>([]);
  /** Where this upload belongs: the card being answered, else the box's own ticket. */
  const where = () => opts.ticketIdOf?.() ?? ticketId;
  const upload = async (files: File[]) => {
    if (!files.length) return;
    if (!companyId) {
      setError("Can't attach a file yet: the company isn't loaded.");
      return;
    }
    const forTicket = where();
    setBusy(true);
    setError(null);
    try {
      for (const f of files) {
        const markdown = await uploadAttachmentFile(companyId, f, forTicket);
        setAttached((all) => [...all, markdown]);
      }
    } catch (err) {
      setError(attachmentErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const onPaste = (e: ClipboardEvent) => {
    const files = [...e.clipboardData.files];
    if (!files.length) return;
    // A copied screenshot has no text; when there is text too, it still pastes as usual.
    if (!e.clipboardData.getData("text/plain")) e.preventDefault();
    void upload(files);
  };
  const remove = (markdown: string) => setAttached((all) => all.filter((m) => m !== markdown));
  const clear = () => {
    setAttached([]);
    setError(null);
  };
  /** Attaches text as a .txt file, for what is too long to send as a message. Returns the text file's Markdown. */
  const uploadText = async (text: string, name = "message.txt"): Promise<string> => {
    if (!companyId) throw new Error("Can't attach a file yet: the company isn't loaded.");
    const forTicket = where();
    setBusy(true);
    setError(null);
    try {
      const data = await base64(new Blob([text], { type: "text/plain" }));
      const r = await api<{ markdown: string }>(`/api/companies/${companyId}/images`, { method: "POST", body: { data, name, ...(forTicket ? { ticketId: forTicket } : {}) } });
      return r.markdown;
    } finally {
      setBusy(false);
    }
  };
  const button = <AttachFileButton busy={busy} disabled={!companyId} onFiles={(files) => void upload(files)} />;
  return { onPaste, button, error, busy, attached, remove, clear, setAttached, uploadText };
}

const ATTACHED = /(!?)\[([^\]]*)\]\((\/api\/ticket-images\/[0-9a-f-]{36})\)\n?/g;

/** What's attached to a text box, pictures as thumbnails and files by name, each with Remove. */
export function ImagePreviews({ attached, onRemove }: { attached: string[]; onRemove: (markdown: string) => void }) {
  if (!attached.length) return null;
  return (
    <div className="image-previews">
      <div className="image-thumbs">
        {attached.map((markdown, i) => {
          const m = [...markdown.matchAll(ATTACHED)][0];
          if (!m) return null;
          return (
            <figure key={`${markdown}-${i}`}>
              {m[1] ? <img src={m[3]} alt={m[2] || "image"} /> : <span className="file-chip">{m[2]}</span>}
              <button type="button" className="thumb-remove" aria-label="Remove" title="Remove" onClick={() => onRemove(markdown)}>
                ×
              </button>
            </figure>
          );
        })}
      </div>
    </div>
  );
}
