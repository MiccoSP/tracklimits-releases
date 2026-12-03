// Runs a scripted fake race weekend against a running plugin.
//   terminal 1: npm start            (plugin, uses config.json or defaults)
//   terminal 2: npm run mock
import { MockAcServer } from "./mock-ac-server.ts";

const commandPort = Number(process.env.AC_COMMAND_PORT ?? 11000);
const pluginPort = Number(process.env.AC_PLUGIN_PORT ?? 12000);

const server = new MockAcServer({
  commandPort,
  pluginPort,
  session: {
    serverName: "Friday Night Hotlaps",
    track: "ks_nordschleife",
    trackConfig: "nordschleife",
    name: "Practice",
    type: 1,
  },
});

const drivers = [
  { carId: 0, name: "Alex", guid: "76561198000000001", carModel: "bmw_m4_gt3", skin: "white" },
  { carId: 1, name: "Sam", guid: "76561198000000002", carModel: "bmw_m4_gt3", skin: "blue" },
  { carId: 2, name: "Jordan", guid: "76561198000000003", carModel: "bmw_m4_gt3", skin: "red" },
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = (base: number) => base + Math.round((Math.random() - 0.5) * 4000);

await server.start();
console.log(`[mock] AC server on udp:${commandPort}, sending events to udp:${pluginPort}`);

server.newSession();
await sleep(200);
for (const d of drivers) {
  server.connect(d);
  await sleep(100);
}

for (let lap = 1; lap <= 3; lap++) {
  for (const d of drivers) {
    const cuts = Math.random() < 0.2 ? 1 + Math.floor(Math.random() * 3) : 0;
    const time = jitter(420_000 + d.carId * 1500 - lap * 800);
    server.lap(d.carId, time, cuts);
    console.log(`[mock] lap ${lap} ${d.name} ${time}ms cuts=${cuts}`);
    await sleep(150);
  }
}

server.disconnect(2);
await sleep(300);
console.log(`[mock] done. received ${server.received.length} command packets from plugin`);
await server.stop();
