// client/js/icons.mjs — the icon set. Tabler Icons (tabler.io), MIT license.
// Stroke icons: 24 viewBox, currentColor, stroke-width 2, round caps — the
// Tabler style. No emoji anywhere in the UI.
//
// Tabler Icons, Copyright (c) 2020-2024 Paweł Kura, MIT License
// (https://github.com/tabler/tabler-icons/blob/master/LICENSE)

const PATHS = {
  "chevron-down": `<path d="M6 9l6 6 6-6" />`,
  "check": `<path d="M5 12l4 4L19 6" />`,
  "history": `<path d="M4.5 7.5a9 9 0 1 1-1.5 7.5M1.5 3v6h6M12 6v6l4.5 3" />`,
  "minus": `<path d="M5 12h14" />`,
  "face-scan": `<path d="M8 3H3v5M16 3h5v5M21 16v5h-5M8 21H3v-5M8 10h.01M16 10h.01M9 15a4 4 0 0 0 6 0" />`,
  "plus": `<path d="M5 12h14M12 5v14" />`,
  "folder": `<path d="M5 4h4l3 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z" />`,
  "volume": `<path d="M4 9h4l5-4v14l-5-4H4z" /><path d="M17 8a6 6 0 0 1 0 8M20 5a10 10 0 0 1 0 14" />`,
  "volume-off": `<path d="M4 9h4l5-4v14l-5-4H4zM17 9l5 6M22 9l-5 6" />`,
  "repeat": `<path d="M4 10V7h15l-3-3M20 14v3H5l3 3M19 7l-3 3M5 17l3-3" />`,
  "open-viewer": `<path d="M14 3h7v7M21 3l-11 11M10 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5" />`,
  "full-screen": `<path d="M8 3H3v5M16 3h5v5M21 16v5h-5M8 21H3v-5" />`,
  "refresh": `<path d="M20 7v5h-5" /><path d="M4 17v-5h5" /><path d="M6.1 7a7 7 0 0 1 11.6-2L20 8M4 16l2.3 3A7 7 0 0 0 17.9 17" />`,
  "pin": `<path d="M16 3l5 5-4 1-4 4v4l-3-3-7 7 7-7-3-3h4l4-4z" />`,
  "thumb-up": `<path stroke="none" d="M0 0h24v24H0z" fill="none"/>
  <path d="M7 11v8a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1v-7a1 1 0 0 1 1 -1h3a4 4 0 0 0 4 -4v-1a2 2 0 0 1 4 0v5h3a2 2 0 0 1 2 2l-1 5a2 3 0 0 1 -2 2h-7a3 3 0 0 1 -3 -3" />`,
  "thumb-down": `<path stroke="none" d="M0 0h24v24H0z" fill="none"/>
  <path d="M7 13v-8a1 1 0 0 0 -1 -1h-2a1 1 0 0 0 -1 1v7a1 1 0 0 0 1 1h3a4 4 0 0 1 4 4v1a2 2 0 0 0 4 0v-5h3a2 2 0 0 0 2 -2l-1 -5a2 3 0 0 0 -2 -2h-7a3 3 0 0 0 -3 3" />`,
  "star": `<path stroke="none" d="M0 0h24v24H0z" fill="none"/>
  <path d="M12 17.75l-6.172 3.245l1.179 -6.873l-5 -4.867l6.9 -1l3.086 -6.253l3.086 6.253l6.9 1l-5 4.867l1.179 6.873z" />`,
  "bookmark": `<path stroke="none" d="M0 0h24v24H0z" fill="none"/>
  <path d="M5 21v-16a2 2 0 0 1 2 -2h10a2 2 0 0 1 2 2v16l-7 -4z" />`,
  "info-circle": `<path stroke="none" d="M0 0h24v24H0z" fill="none"/>
  <path d="M3 12a9 9 0 1 0 18 0a9 9 0 0 0 -18 0" />
  <path d="M12 9h.01" />
  <path d="M11 12h1v4h1" />`,
  "x": `<path stroke="none" d="M0 0h24v24H0z" fill="none"/>
  <path d="M18 6l-12 12" />
  <path d="M6 6l12 12" />`,
  "player-pause": `<path stroke="none" d="M0 0h24v24H0z" fill="none"/>
  <path d="M6 5m0 1a1 1 0 0 1 1 -1h2a1 1 0 0 1 1 1v12a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1z" />
  <path d="M14 5m0 1a1 1 0 0 1 1 -1h2a1 1 0 0 1 1 1v12a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1z" />`,
  "player-play": `<path stroke="none" d="M0 0h24v24H0z" fill="none"/>
  <path d="M7 4v16l13 -8z" />`,
  "view-two-up": `<path stroke="none" d="M0 0h24v24H0z" fill="none"/>
  <rect x="3.5" y="6" width="6.5" height="12" rx="1.5" />
  <rect x="14" y="6" width="6.5" height="12" rx="1.5" />
  <path d="M12 4v16" />`,
  "view-one-up": `<path stroke="none" d="M0 0h24v24H0z" fill="none"/>
  <rect x="4" y="4" width="11" height="11" rx="2" />
  <rect x="9" y="9" width="11" height="11" rx="2" />`,
  "view-split": `<path stroke="none" d="M0 0h24v24H0z" fill="none"/>
  <rect x="3" y="7" width="7" height="10" rx="1.5" />
  <rect x="14" y="7" width="7" height="10" rx="1.5" />
  <path d="M12 3v18" />
  <circle cx="12" cy="3" r="0.5" fill="currentColor" />
  <circle cx="12" cy="21" r="0.5" fill="currentColor" />`,
  "view-difference": `<path stroke="none" d="M0 0h24v24H0z" fill="none"/>
  <rect x="4" y="4" width="16" height="16" rx="2" />
  <path d="M5 14 L14 5" />
  <path d="M5 19 L19 5" />
  <path d="M10 19 L19 10" />
  <path d="M15 19 L19 15" />`,
  "opacity": `<path stroke="none" d="M0 0h24v24H0z" fill="none"/>
  <rect x="4" y="4" width="16" height="16" rx="2" />
  <path d="M4 12h16v6a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2z" fill="currentColor" stroke="none" />`,
  "filter": `<path stroke="none" d="M0 0h24v24H0z" fill="none"/>
  <path d="M4 5h16l-6 7v5l-4 2v-7z" />`,
  "contrast": `<path stroke="none" d="M0 0h24v24H0z" fill="none"/>
  <circle cx="12" cy="12" r="9" />
  <path d="M12 4a8 8 0 0 0 0 16z" fill="currentColor" stroke="none" />`,
  "lock": `<path stroke="none" d="M0 0h24v24H0z" fill="none"/>
  <path d="M5 13a2 2 0 0 1 2 -2h10a2 2 0 0 1 2 2v6a2 2 0 0 1 -2 2h-10a2 2 0 0 1 -2 -2v-6z" />
  <path d="M11 16a1 1 0 1 0 2 0a1 1 0 0 0 -2 0" />
  <path d="M8 11v-4a4 4 0 1 1 8 0v4" />`,
  "lock-open": `<path stroke="none" d="M0 0h24v24H0z" fill="none"/>
  <path d="M5 11m0 2a2 2 0 0 1 2 -2h10a2 2 0 0 1 2 2v6a2 2 0 0 1 -2 2h-10a2 2 0 0 1 -2 -2z" />
  <path d="M12 15a1 1 0 1 0 0 2a1 1 0 0 0 0 -2" />
  <path d="M8 11v-5a4 4 0 1 1 8 0" />`,
  "trash": `<path stroke="none" d="M0 0h24v24H0z" fill="none"/>
  <path d="M4 7l16 0" />
  <path d="M10 11l0 6" />
  <path d="M14 11l0 6" />
  <path d="M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2 -2l1 -12" />
  <path d="M9 7v-3a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v3" />`,
  "eye-off": `<path stroke="none" d="M0 0h24v24H0z" fill="none"/>
  <path d="M10.585 10.587a2 2 0 0 0 2.829 2.828" />
  <path d="M16.681 16.673a8.717 8.717 0 0 1 -4.681 1.327c-3.6 0 -6.6 -2 -9 -6c1.272 -2.12 2.712 -3.678 4.32 -4.674m2.86 -1.146a9.055 9.055 0 0 1 1.82 -.18c3.6 0 6.6 2 9 6c-.666 1.11 -1.379 2.067 -2.138 2.87" />
  <path d="M3 3l18 18" />`,
  "wand": `<path stroke="none" d="M0 0h24v24H0z" fill="none"/>
  <path d="M6 21l15 -15l-3 -3l-15 15l3 3" />
  <path d="M14 7l3 3" />
  <path d="M9 5l1.5 1.5" />
  <path d="M8.5 8.5l1.5 1.5" />
  <path d="M5 9l1.5 1.5" />`,
  "menu": `<path d="M4 6h16" />
  <path d="M4 12h16" />
  <path d="M4 18h16" />`,
  "layout-split": `<rect x="3" y="3" width="18" height="18" rx="2" />
  <line x1="15" y1="3" x2="15" y2="21" />`,
  "feed-cards": `<rect x="4" y="3" width="16" height="8" rx="1.5" /><rect x="4" y="14" width="16" height="7" rx="1.5" />`,
  "feed-grid": `<rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /><rect x="14" y="14" width="7" height="7" rx="1" />`,
  "layout-stacked": `<rect x="3" y="3" width="18" height="18" rx="2" />
  <line x1="3" y1="15" x2="21" y2="15" />`,
  "layout-rev": `<rect x="3" y="3" width="18" height="18" rx="2" />
  <line x1="9" y1="3" x2="9" y2="21" />`,
  "layout-stacked-rev": `<rect x="3" y="3" width="18" height="18" rx="2" />
  <line x1="3" y1="9" x2="21" y2="9" />`,
  "anchor": `<path stroke="none" d="M0 0h24v24H0z" fill="none"/>
  <circle cx="12" cy="5" r="3" />
  <line x1="12" y1="22" x2="12" y2="8" />
  <path d="M5 12H2a10 10 0 0 0 20 0h-3" />`,
  "keyboard": `<path stroke="none" d="M0 0h24v24H0z" fill="none"/>
  <rect x="2" y="6" width="20" height="12" rx="2" />
  <path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M6 14h.01M18 14h.01M9 14h6" />`,
  "arrow-up": `<path d="M12 19V5" />
  <path d="M5 12l7-7 7 7" />`,
  "download": `<path stroke="none" d="M0 0h24v24H0z" fill="none"/>
  <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2 -2v-2" />
  <path d="M7 11l5 5l5 -5" />
  <path d="M12 4l0 12" />`,
  "archive": `<path d="M5 3h10l4 4v12a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2z" />
  <path d="M15 3v4h4M10 4v1m2 1v1m-2 1v1m2 1v1m-2 1v1" />
  <rect x="9" y="15" width="4" height="3" rx="1" />`,
  "rotate-clockwise-2": `<path d="M9 4.55a8 8 0 0 1 6 14.9m0 -4.45v5h5" />
  <path d="M5.63 7.16l0 .01" />
  <path d="M4.06 11l0 .01" />
  <path d="M4.63 15.1l0 .01" />
  <path d="M7.16 18.37l0 .01" />
  <path d="M11 19.94l0 .01" />`,
  "rotate-2": `<path d="M15 4.55a8 8 0 0 0 -6 14.9m0 -4.45v5h-5" />
  <path d="M18.37 7.16l0 .01" />
  <path d="M13 19.94l0 .01" />
  <path d="M16.84 18.37l0 .01" />
  <path d="M19.37 15.1l0 .01" />
  <path d="M19.94 11l0 .01" />`,
};

export function iconSvg(name, size = 14) {
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${PATHS[name] ?? ""}</svg>`;
}
