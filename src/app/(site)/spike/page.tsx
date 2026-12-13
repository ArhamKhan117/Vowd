import { notFound } from "next/navigation";
import SpikeHarness from "./harness";

// Dev-only harness for the Fiber browser-node spikes. Disabled unless VOWD_SPIKES=1.
export default function SpikePage() {
  if (process.env.VOWD_SPIKES !== "1") notFound();
  return <SpikeHarness />;
}
