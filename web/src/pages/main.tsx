import { render } from "preact";
import { skipClosedWindows } from "../back-button";
import { App, InsideAnotherSite } from "./app";
import { forgetOldSecrets } from "./known-secrets";
import "../styles.css";
import "./pages.css";

const root = document.getElementById("app");
const isSupported =
  "showModal" in HTMLDialogElement.prototype &&
  "arrayBuffer" in Blob.prototype &&
  "WebAssembly" in window;
// Otherwise the page stays empty and too-old.js says why.
if (root && window.top !== window.self) {
  // A server says this in a header, which GitHub Pages can't send.
  render(<InsideAnotherSite />, root);
} else if (root && isSupported) {
  skipClosedWindows();
  forgetOldSecrets();
  render(<App />, root);
}
