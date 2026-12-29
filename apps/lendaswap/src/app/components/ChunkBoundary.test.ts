import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { ChunkBoundary } from "./ChunkBoundary";

const child = createElement("p", null, "content");

function rendered(props: { optional?: boolean }, failed: boolean) {
  const boundary = new ChunkBoundary({ children: child, ...props });
  if (failed) boundary.state = ChunkBoundary.getDerivedStateFromError();
  return boundary.render();
}

describe("ChunkBoundary", () => {
  it("renders its children while nothing failed", () => {
    expect(rendered({}, false)).toMatchObject({ props: { children: child } });
  });

  it("offers a reload when a page failed", () => {
    expect(rendered({}, true)).toMatchObject({ props: { role: "alert" } });
  });

  it("drops an optional part that failed", () => {
    expect(rendered({ optional: true }, true)).toBeNull();
  });
});
