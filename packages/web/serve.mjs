// Serves packages/web/public on 127.0.0.1 so you can look at the site. No dependencies.
//   npm run web            (port 4173)      npm run web -- 5000
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("./public/", import.meta.url));
const port = Number(process.argv[2] ?? 4173);
const types = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg" };

createServer(async (req, res) => {
  try {
    let p = decodeURIComponent((req.url ?? "/").split("?")[0]);
    if (p.endsWith("/")) p += "index.html";
    if (!extname(p)) p += ".html";
    const file = normalize(join(root, p));
    if (file !== root.slice(0, -1) && !file.startsWith(root)) { res.writeHead(403).end("no"); return; }
    const body = await readFile(file);
    res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" }).end(body);
  } catch { res.writeHead(404, { "content-type": "text/plain" }).end("not found"); }
}).listen(port, "127.0.0.1", () => console.error(`Pennyweight site: http://127.0.0.1:${port}`));
