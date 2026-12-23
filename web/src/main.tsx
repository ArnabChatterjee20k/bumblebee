import { render } from "preact";
import { App } from "./app";
import { skipClosedWindows } from "./back-button";
import "./styles.css";

const root = document.getElementById("app");
const isSupported =
  "showModal" in HTMLDialogElement.prototype &&
  "arrayBuffer" in Blob.prototype &&
  "WebAssembly" in window;
// Otherwise the page stays empty and too-old.js says why.
if (root && isSupported) {
  skipClosedWindows();
  render(<App />, root);
}
