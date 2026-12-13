// The content area of a guest or public page that renders on the client: tall enough in every
// state (loading, not found, loaded) that the footer starts below the first screen, so it never
// jumps when the loaded content replaces the loading state.
import type { ReactNode } from "react";

export function PageFrame({ children }: { children: ReactNode }) {
  return <div className="min-h-[80svh]">{children}</div>;
}
