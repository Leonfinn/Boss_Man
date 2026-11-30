// BOS-3106: the Blocked lane's cards in groups by what they wait on: "7 wait on BOS-2890 (in review)", "4 until 1 Dec",
// "2 wait on nothing named" (first, as a fault). The cards come from the caller so the lane keeps one card renderer.
import type { ReactNode } from "react";
import type { BlockGroup } from "@boss-man/shared";

export function BlockGroups<T>({ groups, card }: { groups: Array<BlockGroup<T>>; card: (t: T) => ReactNode }) {
  return (
    <>
      {groups.map((g) => (
        <div className={`block-group${g.kind === "nothing" ? " fault" : ""}`} key={g.key} data-testid="block-group" role="group" aria-label={g.line}>
          <h3 className="block-group-head">
            {g.line}
            {g.kind === "nothing" ? " (a fault: nothing will release these)" : ""}
          </h3>
          {g.tickets.map(card)}
        </div>
      ))}
    </>
  );
}
