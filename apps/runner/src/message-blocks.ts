/**
 * A run's message text, kept as the separate blocks the model wrote (BOS-3651). A model writes text,
 * calls a tool, then writes more: ACP sends every piece as an agent_message_chunk, and joining them
 * all with nothing between glued a note written before a tool call onto the start of the final reply
 * ("Need exact names.I've set up both tasks."). A tool call, or a new prompt in the same run, ends the
 * block being written; the next chunk starts a new one.
 */
export class MessageBlocks {
  private done: string[] = [];
  private current = "";
  private broken = false;

  add(chunk: string) {
    if (!chunk) return;
    if (this.broken && this.current.trim()) {
      this.done.push(this.current);
      this.current = "";
    }
    this.broken = false;
    this.current += chunk;
  }

  /** A tool call or a new prompt: text that follows is a new block. */
  split() {
    this.broken = true;
  }

  /** Every block with text, in order, each trimmed. */
  blocks(): string[] {
    return [...this.done, this.current].map((b) => b.trim()).filter(Boolean);
  }

  /**
   * The agent_message update for the run's end, or null when it wrote nothing. `text` is the blocks
   * joined by a blank line, so a reader of `text` alone never sees two blocks run together; `blocks`
   * is sent when there is more than one, so the owner chat can show the earlier ones apart. The whole
   * is held to `max` characters, the last block first, since the last block is the reply.
   */
  update(max = 20_000): { kind: "agent_message"; text: string; blocks?: string[] } | null {
    const all = this.blocks();
    if (!all.length) return null;
    const kept: string[] = [];
    let room = max;
    for (let i = all.length - 1; i >= 0 && room > 0; i--) {
      const b = all[i]!.slice(0, room);
      kept.unshift(b);
      room -= b.length + 2;
    }
    const text = kept.join("\n\n").slice(0, max);
    return kept.length > 1 ? { kind: "agent_message", text, blocks: kept } : { kind: "agent_message", text };
  }
}
