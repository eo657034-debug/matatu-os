import { createElement } from "react";
import type { SVGProps } from "react";

/**
 * One stroke icon set for every Matatu OS app.
 * Paths are 24x24, drawn with currentColor so each app styles them with CSS.
 */
export const ICONS: Record<string, string[]> = {
  check: ["M20 6 9 17l-5-5"],
  ticket: ["M3 8a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v2a2 2 0 0 0 0 4v2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-2a2 2 0 0 0 0-4Z", "M13 6v2M13 11v2M13 16v2"],
  shield: ["M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z", "m9 12 2 2 4-4"],
  bus: ["M4 16V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v10", "M4 16h16", "M4 10h16", "M8 16v4", "M16 16v4"],
  phone: ["M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 2 .7 2.9a2 2 0 0 1-.5 2.1L8 10a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.5c.9.3 1.9.6 2.9.7a2 2 0 0 1 1.7 2Z"],
  cash: ["M2 7h20v10H2z", "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6"],
  warn: ["M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z", "M12 9v4", "M12 17h.01"],
  pin: ["M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z", "M12 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z"],
  person: ["M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z", "M4 21a8 8 0 0 1 16 0"],
  exit: ["M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4", "M16 17l5-5-5-5", "M21 12H9"],
  refresh: ["M21 12a9 9 0 1 1-2.6-6.4", "M21 3v6h-6"],
  flag: ["M5 21V4", "M5 4h12l-2 4 2 4H5"],
  play: ["m6 4 14 8-14 8V4Z"],
  clock: ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z", "M12 7v5l3 2"],
  brake: ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z", "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z"],
  tyre: ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z", "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z", "M12 3v3M12 18v3M3 12h3M18 12h3"],
  light: ["M9 18h6", "M10 21h4", "M12 3a6 6 0 0 0-4 10.5c.7.7 1 1.5 1 2.5h6c0-1 .3-1.8 1-2.5A6 6 0 0 0 12 3Z"],
  horn: ["M3 10v4h3l4 4V6L6 10Z", "M15 8a5 5 0 0 1 0 8", "M18 5a9 9 0 0 1 0 14"],
  wiper: ["M4 18c2-6 6-9 8-9s6 3 8 9", "M12 9V4", "M9 18l3-3 3 3"],
  belt: ["M6 4h12v16H6z", "M9 4v16"],
  door: ["M4 3h16v18H4z", "M9 12h.01", "M4 21h16"],
  fire: ["M12 2s5 5 5 10a5 5 0 0 1-10 0c0-2 1-3 2-4 0 2 1 3 2 3 1 0 1-1 1-2 0-2-1-4-2-5 2 1 2-1 2-2Z"],
  oil: ["M12 3s6 6.5 6 11a6 6 0 0 1-12 0c0-4.5 6-11 6-11Z"],
  wrench: ["M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.3 2.3-2.7-2.7Z"],
  body: ["M3 16h18", "M5 16l2-6h10l2 6", "M6 10h12", "M7 16v2", "M17 16v2"],
  search: ["M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z", "m21 21-4.3-4.3"],
  plus: ["M12 5v14", "M5 12h14"],
  minus: ["M5 12h14"],
  menu: ["M4 6h16", "M4 12h16", "M4 18h16"],
  close: ["m6 6 12 12", "m18 6-12 12"],
  home: ["M3 10.5 12 3l9 7.5", "M5 9v12h14V9", "M9 21v-6h6v6"],
  grid: ["M4 4h6v6H4z", "M14 4h6v6h-6z", "M4 14h6v6H4z", "M14 14h6v6h-6z"],
  route: ["M5 5h6a4 4 0 0 1 0 8H9a4 4 0 0 0 0 8h10", "M5 3v4", "M19 17v4"],
  map: ["M9 4 3 6v14l6-2 6 2 6-2V4l-6 2Z", "M9 4v14", "M15 6v14"],
  building: ["M4 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16", "M16 9h3a1 1 0 0 1 1 1v11", "M8 7h4", "M8 11h4", "M8 15h4", "M3 21h18"],
  users: ["M16 21a5 5 0 0 0-10 0", "M11 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z", "M21 21a4 4 0 0 0-3-3.9", "M17 3.1a4 4 0 0 1 0 7.8"],
  bell: ["M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9", "M10.3 21a2 2 0 0 0 3.4 0"],
  lock: ["M5 11h14v10H5z", "M8 11V7a4 4 0 0 1 8 0v4"],
  key: ["M21 2l-2 2", "M15.5 6.5 18 9", "M11.6 10.4a5.5 5.5 0 1 0-7.8 7.8 5.5 5.5 0 0 0 7.8-7.8Z", "m11.6 10.4 3.9-3.9"],
  settings: ["M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z", "M12 2v3", "M12 19v3", "M2 12h3", "M19 12h3", "M4.9 4.9 7 7", "M17 17l2.1 2.1", "M19.1 4.9 17 7", "M7 17l-2.1 2.1"],
  help: ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z", "M9.5 9a2.5 2.5 0 0 1 5 0c0 1.5-2.5 2-2.5 4", "M12 17h.01"],
  download: ["M12 3v12", "m7 10 5 5 5-5", "M4 21h16"],
  upload: ["M12 21V9", "m7 14 5-5 5 5", "M4 3h16"],
  eye: ["M2 12s4-7 10-7 10 7 10 7-4 7-10 7-10-7-10-7Z", "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z"],
  eyeOff: ["M2 12s4-7 10-7 10 7 10 7-4 7-10 7-10-7-10-7Z", "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z", "m3 3 18 18"],
  file: ["M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z", "M14 3v6h6"],
  wallet: ["M3 7h18v12H3z", "M3 7a2 2 0 0 1 2-2h14", "M16 13h2"],
  calendar: ["M4 5h16v16H4z", "M8 3v4", "M16 3v4", "M4 10h16"],
  star: ["M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1-5.4-2.9-5.4 2.9 1-6.1-4.4-4.3 6.1-.9Z"],
  chart: ["M4 20V10", "M10 20V4", "M16 20v-7", "M22 20H2"],
  arrowRight: ["M4 12h16", "m14 6 6 6-6 6"],
  spark: ["M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9Z", "M19 15.5l.8 1.7 1.7.8-1.7.8-.8 1.7-.8-1.7-1.7-.8 1.7-.8Z"],
  chevronDown: ["m6 9 6 6 6-6"]
};

export interface IconProps {
  name: keyof typeof ICONS | string;
  size?: number;
  className?: string;
}

export function Icon({ name, size = 22, className }: IconProps) {
  const paths = ICONS[name] ?? ICONS.check ?? [];
  const svgProps: SVGProps<SVGSVGElement> = {
    className: className ?? "ico",
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 2,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": true
  };
  return createElement("svg", svgProps, paths.map(path => createElement("path", { key: path, d: path })));
}
