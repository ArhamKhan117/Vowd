import { HostSessionProvider } from "@/components/host/session";

// Every console page needs a signed-in host; /host/login lives outside this group. The console
// frame names the network itself (top bar trail and footer), so it has no network strip above it.
export default function HostConsoleLayout({ children }: { children: React.ReactNode }) {
  return <HostSessionProvider>{children}</HostSessionProvider>;
}
