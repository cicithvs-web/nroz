import http from "node:http";

const PORT = Number(process.env.PORT) || 3000;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Content-Type", "application/json; charset=utf-8");

  if (url.pathname === "/health") {
    res.end(JSON.stringify({ status: "ok", uptime: process.uptime() }));
    return;
  }

  res.end(JSON.stringify({ message: "Nroz TypeScript API Starter siap!", path: url.pathname }));
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Server berjalan di http://0.0.0.0:${PORT}`);
});
