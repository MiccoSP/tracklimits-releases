// Pretends to be an AC server rented from a hosting company, for trying the cloud ingest locally:
// sends its plugin data to the ingest port Track Limits gave it, and serves the public /INFO page.
// Usage: node tools/mock-hosted-server.ts <ingestPort> [httpPort=18081]
import { createServer } from "node:http";
import { MockAcServer } from "./mock-ac-server.ts";

const ingestPort = Number(process.argv[2]);
const httpPort = Number(process.argv[3] ?? 18081);
if (!ingestPort) {
  console.error("usage: node tools/mock-hosted-server.ts <ingestPort> [httpPort]");
  process.exit(1);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const info = createServer((_req, res) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ name: "Hosted test", track: "ks_vallelunga-extended_circuit", cars: ["ks_mazda_mx5_cup"] }));
});
await new Promise<void>((r) => info.listen(httpPort, "127.0.0.1", r));

const ac = new MockAcServer({
  commandPort: 31555,
  pluginPort: ingestPort,
  session: { serverName: "Hosted test", track: "ks_vallelunga", trackConfig: "extended_circuit", name: "Practice", type: 1 },
});
await ac.start();
console.log(`hosted mock: sending to 127.0.0.1:${ingestPort}, /INFO on :${httpPort}`);

ac.newSession();
const drivers = [
  { carId: 0, name: "Alex", guid: "76561198000000001", carModel: "ks_mazda_mx5_cup", skin: "a" },
  { carId: 1, name: "Sam", guid: "76561198000000002", carModel: "ks_mazda_mx5_cup", skin: "b" },
];
for (const d of drivers) ac.connect(d);
await sleep(300);
const laps = [
  [0, 112_480, 0], [1, 111_905, 0], [0, 111_620, 0], [1, 110_990, 1], [0, 111_204, 0], [1, 111_455, 0],
] as const;
for (const [car, ms, cuts] of laps) {
  ac.lap(car, ms, cuts);
  console.log(`lap: ${drivers[car].name} ${ms} ms${cuts ? ` (${cuts} cut)` : ""}`);
  await sleep(400);
}
console.log("done driving; staying up (Ctrl-C to stop)");
setInterval(() => {}, 60_000);
