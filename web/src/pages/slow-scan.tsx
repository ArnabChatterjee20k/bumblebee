import { useEffect, useState } from "preact/hooks";

/** Long enough to hold up the phone, and for the other person to get to their code. */
const SLOW_AFTER = 20_000;

/** Whether the camera has been on for a while without reading anything. `heard`: it has now. */
export function useSlowScan(isScanning: boolean): { isSlow: boolean; heard: () => void } {
  const [isSlow, setSlow] = useState(false);
  const [codes, setCodes] = useState(0);
  useEffect(() => {
    if (!isScanning) return;
    const timer = setTimeout(() => setSlow(true), SLOW_AFTER);
    return () => clearTimeout(timer);
  }, [isScanning, codes]);
  const heard = () => {
    setSlow(false);
    setCodes((codes) => codes + 1);
  };
  return { isSlow, heard };
}

export const NothingRead = () => (
  <p role="status">
    No code read yet. Keep some distance, avoid glare and wipe the lens. Or go on without this
    camera, see below.
  </p>
);
