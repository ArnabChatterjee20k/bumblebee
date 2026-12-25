// Like GitHub Pages: only files, below /bumblebee/, and no headers of our own.
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";

const root = new URL(`../../web/${process.env.PAGES ?? "dist-pages"}/`, import.meta.url).pathname;
const types = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".webm": "video/webm",
  ".json": "application/json",
};

createServer(async (request, response) => {
  const { pathname, search } = new URL(request.url ?? "/", "http://localhost");
  if (pathname === "/another-site") {
    response.writeHead(200, { "content-type": "text/html" });
    return response.end(
      `<iframe src="http://localhost:${process.env.PORT}/bumblebee/#c=${search.slice(1)}"></iframe>`,
    );
  }
  const path = normalize(decodeURIComponent(pathname));
  const file = path === "/bumblebee/" ? "index.html" : path.slice("/bumblebee/".length);
  const isInside = path.startsWith("/bumblebee/");
  const found = isInside ? await stat(join(root, file)).catch(() => null) : null;
  if (!found?.isFile()) return response.writeHead(404).end();
  const type = types[extname(file)] ?? "application/octet-stream";
  response.writeHead(200, { "content-type": type });
  createReadStream(join(root, file)).pipe(response);
}).listen(Number(process.env.PORT), process.env.HOST ?? "127.0.0.1");
