// Inline icons for guest screens (1.6px stroke, currentColor). Decorative: aria-hidden.
import type { ReactNode } from "react";

function Icon({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className ?? "h-[18px] w-[18px]"}>
      {children}
    </svg>
  );
}

export const CalendarIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <rect x="3.5" y="5" width="17" height="15.5" rx="2.5" />
    <path d="M3.5 9.5h17M8 3v4M16 3v4" />
  </Icon>
);

export const PinIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <path d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11Z" />
    <circle cx="12" cy="10" r="2.3" />
  </Icon>
);

export const VideoIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <rect x="3" y="6" width="12.5" height="12" rx="2.5" />
    <path d="m15.5 10.5 5.5-3v9l-5.5-3" />
  </Icon>
);

export const SeatIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <path d="M7 12V6.5A2.5 2.5 0 0 1 9.5 4h5A2.5 2.5 0 0 1 17 6.5V12" />
    <path d="M5 12h14v3.5H5zM7 15.5V20M17 15.5V20" />
  </Icon>
);

export const UserIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <circle cx="12" cy="8.5" r="3.5" />
    <path d="M5 20c.8-3.6 3.6-5.5 7-5.5s6.2 1.9 7 5.5" />
  </Icon>
);

export const ShieldIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <path d="M12 3.5 5 6v5.5c0 4.4 3 7.9 7 9 4-1.1 7-4.6 7-9V6l-7-2.5Z" />
    <path d="m9 12 2 2 4-4" />
  </Icon>
);

export const ClockIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7.5V12l3 2" />
  </Icon>
);

export const ExternalIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <path d="M14 4h6v6M20 4l-9 9M18 14v4.5A1.5 1.5 0 0 1 16.5 20h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H10" />
  </Icon>
);

export const ChevronIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <path d="m9 6 6 6-6 6" />
  </Icon>
);

export const WalletIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <rect x="3" y="6" width="18" height="13" rx="2.5" />
    <path d="M3 10h18M16.5 14.5h1" />
  </Icon>
);

export const GroupIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <circle cx="9" cy="8.5" r="3" />
    <path d="M3.5 19.5c.6-3.2 2.8-5 5.5-5s4.9 1.8 5.5 5" />
    <path d="M15.5 5.8a3 3 0 0 1 0 5.4M17.5 14.8c1.6.6 2.7 2.2 3 4.7" />
  </Icon>
);

export const DoorIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <path d="M6 20.5V4.5A1.5 1.5 0 0 1 7.5 3h9A1.5 1.5 0 0 1 18 4.5v16" />
    <path d="M4 20.5h16M14.5 12h.01" />
  </Icon>
);
