const PATHS = {
  computer: "M4 5h16v11H4zM2 20h20M9 16v4M15 16v4",
  device: "M7 2.500h10v19H7zM11 18.500h2",
  everyone:
    "M12 3l4 2.300v4.600L12 12.2 8 9.900V5.300zM7 12l4 2.300v4.600L7 21.2 3 18.900v-4.600zM17 12l4 2.300v4.600l-4 2.3-4-2.300v-4.600z",
  file: "M6 2.500h8l4.5 4.500v14.500H6zM14 2.500V7h4.5",
  folder: "M3 5h6.500l2 2.500H21V19H3z",
  add: "M12 5v14M5 12h14",
  settings: "M4 7h9M17 7h3M4 17h3M11 17h9M15 4.500v5M9 14.500v5",
  close: "M6 6l12 12M18 6L6 18",
  more: "M6 9.500l6 6 6-6",
  down: "M12 4v12M6.5 11l5.5 5.5 5.5-5.500M5 20.500h14",
} as const;

export type IconName = keyof typeof PATHS;

export const Icon = ({ name }: { name: IconName }) => (
  <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
    <path d={PATHS[name]} />
  </svg>
);
