import { useEffect, useState } from "preact/hooks";
import { isOutdated } from "../page-version";

/** Looks when the page is opened or shown again. Nothing asks while nobody looks at it. */
export function NewVersion() {
  const [isOld, setOld] = useState(false);
  useEffect(() => {
    const look = () => {
      if (document.visibilityState === "visible") void isOutdated().then(setOld);
    };
    look();
    document.addEventListener("visibilitychange", look);
    return () => document.removeEventListener("visibilitychange", look);
  }, []);
  return (
    <div class="new-version" role="status">
      {isOld && (
        <>
          <p>There is a newer version of this page.</p>
          <button type="button" class="button" onClick={() => location.reload()}>
            Reload
          </button>
        </>
      )}
    </div>
  );
}
