import { createConnection, createServer } from "node:net";

const port = Number(process.argv[2]);
const backendPort = Number(process.argv[3]);

const server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, (peer) => {
  const address = peer.remoteAddress;
  if (
    address === undefined ||
    !(address.startsWith("127.") || address === "::1" || address.startsWith("::ffff:127."))
  ) {
    peer.destroy();
    return;
  }

  const backend = createConnection({ host: "127.0.0.1", port: backendPort, allowHalfOpen: true });
  peer.on("error", () => backend.destroy());
  backend.on("error", () => peer.destroy());
  peer.pipe(backend).pipe(peer);
});

server.listen(port, "0.0.0.0", () => process.send?.("listening"));
