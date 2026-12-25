import { useEffect, useRef, useState } from "preact/hooks";

type Read = (video: HTMLVideoElement) => Promise<string | null>;

interface Detector {
  detect(source: CanvasImageSource): Promise<{ rawValue: string }[]>;
}
interface DetectorClass {
  new (options: { formats: string[] }): Detector;
  getSupportedFormats(): Promise<string[]>;
}

const LOOK_EVERY = 150;
/** Enough for a code that fills a third of the picture, and quick on old phones. */
const LONGEST_SIDE = 960;
/** Long enough to hold up the phone, and for the other person to get to their code. */
const SLOW_AFTER = 20_000;

// Loaded with the page: on a hotspot the internet may be gone when it is needed.
if (isSecureContext && !("BarcodeDetector" in window)) import("qr/decode.js").catch(() => {});

/** The browser's own reader where there is one, or a small one. */
async function makeReader(): Promise<Read> {
  const { BarcodeDetector } = window as { BarcodeDetector?: DetectorClass };
  const formats = await BarcodeDetector?.getSupportedFormats().catch((): string[] => []);
  if (BarcodeDetector && formats?.includes("qr_code")) {
    const detector = new BarcodeDetector({ formats: ["qr_code"] });
    return async (video) => (await detector.detect(video))[0]?.rawValue ?? null;
  }
  const { decodeQR } = await import("qr/decode.js");
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  return async (video) => {
    const scale = Math.min(1, LONGEST_SIDE / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    context?.drawImage(video, 0, 0, canvas.width, canvas.height);
    const image = context?.getImageData(0, 0, canvas.width, canvas.height);
    try {
      return image ? decodeQR(image) : null;
    } catch {
      return null; // no code in this picture
    }
  };
}

function whyNot(error: unknown): string {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError") {
    return "This page may not use the camera. Allow it in the browser’s settings for this page, or use another way below.";
  }
  if (name === "NotReadableError") {
    return "The camera is in use by another app. Close that, or use another way below.";
  }
  return "There is no camera here that this page can use. Use another way below.";
}

/** Shows the camera, and calls back with every new text that it reads. */
export function Scanner(props: {
  onText: (text: string) => void;
  /** There is no camera, or this page may not use it. */
  onProblem: () => void;
  /** The camera has been on for a while without reading anything new. */
  onSlow?: () => void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const onText = useRef(props.onText);
  onText.current = props.onText;
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    let stream: MediaStream | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let slow: ReturnType<typeof setTimeout> | undefined;
    let isOver = false;
    const waitAgain = () => {
      clearTimeout(slow);
      slow = setTimeout(() => props.onSlow?.(), SLOW_AFTER);
    };
    const stop = () => {
      isOver = true;
      clearTimeout(timer);
      clearTimeout(slow);
      for (const track of stream?.getTracks() ?? []) track.stop();
    };
    const run = async () => {
      const size = { ideal: 1280 };
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment", width: size, height: size },
      });
      if (isOver) return stop();
      waitAgain(); // not before: the person may take their time to allow it
      const element = video.current;
      if (!element) return;
      element.srcObject = stream;
      await element.play();
      const read = await makeReader();
      let last: string | null = null;
      const look = async () => {
        const text = element.videoWidth > 0 ? await read(element).catch(() => null) : null;
        if (isOver) return;
        if (text !== null && text !== last) {
          last = text;
          waitAgain();
          onText.current(text);
        }
        timer = setTimeout(look, LOOK_EVERY);
      };
      await look();
    };
    run().catch((error) => {
      if (isOver) return;
      stop();
      setProblem(whyNot(error));
      props.onProblem();
    });
    return stop;
  }, []);
  if (problem) return <p role="alert">{problem}</p>;
  return <video ref={video} class="camera" muted playsInline aria-label="What the camera sees" />;
}
