// Small inline SVG icon set (stroke icons, currentColor).

import type { ReactElement } from 'react';

type P = { size?: number; className?: string };

function svg(path: ReactElement, { size = 18, className }: P = {}) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {path}
    </svg>
  );
}

export const IconMenu = (p: P) => svg(<path d="M4 6h16M4 12h16M4 18h16" />, p);
export const IconPlus = (p: P) => svg(<path d="M12 5v14M5 12h14" />, p);
export const IconSearch = (p: P) => svg(<><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></>, p);
export const IconMore = (p: P) => svg(<><circle cx="5" cy="12" r="1.2" /><circle cx="12" cy="12" r="1.2" /><circle cx="19" cy="12" r="1.2" /></>, p);
export const IconClose = (p: P) => svg(<path d="M6 6l12 12M18 6 6 18" />, p);
export const IconSend = (p: P) => svg(<path d="M12 19V5M5 12l7-7 7 7" />, p);
export const IconStop = (p: P) => svg(<rect x="7" y="7" width="10" height="10" rx="2" />, p);
export const IconAttach = (p: P) =>
  svg(<path d="M21 11.5 12.6 19.9a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8" />, p);
export const IconChevron = (p: P) => svg(<path d="m9 6 6 6-6 6" />, p);
export const IconDown = (p: P) => svg(<path d="M12 5v14M6 13l6 6 6-6" />, p);
export const IconCheck = (p: P) => svg(<path d="m5 12.5 4.5 4.5L19 7.5" />, p);
export const IconX = (p: P) => svg(<path d="M7 7l10 10M17 7 7 17" />, p);
export const IconFile = (p: P) => svg(<><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5" /></>, p);
export const IconFolder = (p: P) => svg(<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />, p);
export const IconTerminal = (p: P) => svg(<><rect x="3" y="4" width="18" height="16" rx="2" /><path d="m7 9 3 3-3 3M12.5 15H17" /></>, p);
export const IconImage = (p: P) => svg(<><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="9" cy="10" r="1.6" /><path d="m21 16-5-5-8 9" /></>, p);
export const IconEdit = (p: P) => svg(<path d="M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4" />, p);
export const IconInfo = (p: P) => svg(<><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></>, p);
export const IconTrash = (p: P) => svg(<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3" />, p);
export const IconGlobe = (p: P) => svg(<><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" /></>, p);
export const IconTask = (p: P) => svg(<><rect x="4" y="4" width="16" height="16" rx="3" /><path d="m8 12 3 3 5-6" /></>, p);
export const IconTool = (p: P) => svg(<path d="M14.5 6.5a4 4 0 0 0-5.3 5.3L4 17l3 3 5.2-5.2a4 4 0 0 0 5.3-5.3l-2.5 2.5-2.5-2.5z" />, p);
export const IconBrain = (p: P) => svg(<path d="M9 4a3 3 0 0 0-3 3 3 3 0 0 0-2 5 3 3 0 0 0 2 5 3 3 0 0 0 6 1V5a2 2 0 0 0-3-1zM15 4a3 3 0 0 1 3 3 3 3 0 0 1 2 5 3 3 0 0 1-2 5 3 3 0 0 1-6 1" />, p);
export const IconHome = (p: P) => svg(<path d="M4 11 12 4l8 7v8a1 1 0 0 1-1 1h-5v-6h-4v6H5a1 1 0 0 1-1-1z" />, p);
export const IconDownload = (p: P) => svg(<path d="M12 4v11M7 10l5 5 5-5M5 20h14" />, p);
export const IconBack = (p: P) => svg(<path d="m15 6-6 6 6 6" />, p);
export const IconArchive = (p: P) => svg(<><rect x="3" y="4" width="18" height="5" rx="1" /><path d="M5 9v10h14V9M10 13h4" /></>, p);
export const IconSplitCols = (p: P) => svg(<><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M12 4v16" /></>, p);
export const IconSplitRows = (p: P) => svg(<><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 12h18" /></>, p);
export const IconGrid = (p: P) => svg(<><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M12 4v16M3 12h18" /></>, p);
export const IconMainSide = (p: P) => svg(<><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M13 4v16M13 12h8" /></>, p);
export const IconThreeCols = (p: P) => svg(<><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16M15 4v16" /></>, p);
export const IconSinglePane = (p: P) => svg(<rect x="3" y="4" width="18" height="16" rx="2" />, p);
export const IconBalance = (p: P) => svg(<><path d="M4 7h16M4 17h16M8 4v6M16 14v6M12 10v4" /></>, p);
export const IconMaximize = (p: P) => svg(<path d="M15 4h5v5M9 20H4v-5M20 4l-6 6M4 20l6-6" />, p);
export const IconRestore = (p: P) => svg(<path d="M4 14h6v6M20 10h-6V4M14 10l6-6M10 14l-6 6" />, p);
export const IconSidebar = (p: P) => svg(<><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></>, p);
export const IconSplitAdd = (p: P) => svg(<><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M11 4v16M14.5 12h4M16.5 10v4" /></>, p);
export const IconAutoTile = (p: P) => svg(<><rect x="3" y="4" width="8" height="10" rx="1.5" /><rect x="13" y="4" width="8" height="6" rx="1.5" /><rect x="13" y="12" width="8" height="8" rx="1.5" /><rect x="3" y="16" width="8" height="4" rx="1.5" /></>, p);

export function Spinner({ size = 14 }: { size?: number }) {
  return <span className="spinner" style={{ width: size, height: size }} aria-hidden="true" />;
}
