import type { ReactNode } from 'react';

const icons = {
  chat: <path d="M20.5 11.5a6.5 6.5 0 0 1-6.5 6.5h-2l-5 3v-3.5a6.5 6.5 0 0 1 3.5-12h3.5a6.5 6.5 0 0 1 6.5 6ZM8 11.5h8" />,
  usage: <><path d="M4 3v17h17M8 15v-4m5 4V6m5 9V9" /></>,
  mark: <><path d="M12 2.5 20.5 7v10L12 21.5 3.5 17V7L12 2.5Z" /><path d="m3.5 7 8.5 5 8.5-5M12 12v9.5M8 9.6l8.5-4.8" /></>,
  board: <><rect x="3" y="3" width="18" height="18" rx="3" /><path d="M3 10h18m-11 0v11" /></>,
  workbench: <><rect x="3" y="4" width="18" height="16" rx="3" /><path d="M8 4v16m8-16v16" /></>,
  sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" /></>,
  moon: <path d="M20.9 13.35A9 9 0 1 1 10.65 3.1 7 7 0 0 0 20.9 13.35Z" />,
  settings: <><path d="M5 4v5m0 4v7M12 4v9m0 4v3m7-16v3m0 4v9M3 9h4m3 8h4m3-10h4" /></>,
  plus: <path d="M12 5v14M5 12h14" />,
  terminal: <><rect x="3" y="5" width="18" height="14" rx="3" /><path d="m7 9 3 3-3 3m6 0h4" /></>,
  arrow: <path d="M6 18 18 6M8 6h10v10" />,
  branch: <><circle cx="6" cy="5" r="2" /><circle cx="6" cy="19" r="2" /><circle cx="18" cy="6" r="2" /><path d="M6 7v10m12-9c0 5-6 5-12 5" /></>,
  pause: <><rect x="7.25" y="5.5" width="3.5" height="13" rx="1.2" /><rect x="13.25" y="5.5" width="3.5" height="13" rx="1.2" /></>,
  play: <path d="M8.5 5.75v12.5L19 12 8.5 5.75Z" fill="currentColor" stroke="none" />,
} satisfies Record<string, ReactNode>;

export function HubIcon({ name, size = 16 }: { name: keyof typeof icons; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {icons[name]}
    </svg>
  );
}
