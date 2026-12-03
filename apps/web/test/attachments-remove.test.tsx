// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImagePreviews } from "../src/components/ImageAttach";

afterEach(cleanup);

describe("ImagePreviews remove controls (BOS-3426)", () => {
  it("each × removes its own attachment", () => {
    const id = (n: number) => `/api/ticket-images/00000000-0000-4000-8000-00000000000${n}`;
    const items = [1, 2, 3].map((n) => `![img ${n}](${id(n)})`);
    const onRemove = vi.fn();
    render(<ImagePreviews attached={items} onRemove={onRemove} />);
    const buttons = screen.getAllByRole("button", { name: "Remove" });
    expect(buttons).toHaveLength(3);
    fireEvent.click(buttons[1]!);
    expect(onRemove).toHaveBeenCalledTimes(1);
    expect(onRemove).toHaveBeenCalledWith(items[1]);
  });
});
