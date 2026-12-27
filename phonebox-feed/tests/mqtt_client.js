// node mqtt_client.js <dashboard/server folder> <port> <topic>...   password in MQTT_PASSWORD; prints one JSON line per event
const [, , folder, port, ...topics] = process.argv;
const from = (name) => require(require.resolve(name, { paths: [folder] }));
const { WebSocket } = from('ws'), { generate, parser } = from('mqtt-packet');
const out = (o) => console.log(JSON.stringify(o));
const ws = new WebSocket(`ws://127.0.0.1:${port}/mqtt`, 'mqtt'), packets = parser();
ws.on('open', () => ws.send(generate({ cmd: 'connect', protocolId: 'MQTT', protocolVersion: 4, clean: true, clientId: 'test', keepalive: 60, username: 'x', password: process.env.MQTT_PASSWORD })));
ws.on('message', (d) => packets.parse(d));
ws.on('close', () => { out({ event: 'close' }); process.exit(); });
packets.on('packet', (p) => {
  if (p.cmd === 'connack') { out({ event: 'connack', code: p.returnCode }); if (!p.returnCode) ws.send(generate({ cmd: 'subscribe', messageId: 1, subscriptions: topics.map((topic) => ({ topic, qos: 0 })) })); }
  if (p.cmd === 'suback') out({ event: 'suback', granted: p.granted });
  if (p.cmd === 'publish') out({ event: 'publish', topic: p.topic, retain: p.retain, bytes: p.payload.length, value: JSON.parse(p.payload.toString()) });
});
