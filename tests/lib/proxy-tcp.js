#!/usr/bin/env node
// Proxy TCP de una prueba (#396). Cada prueba en modo compartido llega a postgres, clamav-rest, tika o clamd del
// entorno mailhub-pruebas a través de uno de estos proxies, con el nombre del servicio en su red privada: parar o
// pausar el proxy (docker stop/pause) es, para el n8n de la prueba, como parar o pausar ese servicio, sin tocar el
// compartido. Corre en la imagen de n8n (node) sin dependencias.
// Uso: node proxy-tcp.js <puerto> <host destino> <puerto destino>
//      node proxy-tcp.js --salud <http://127.0.0.1:<puerto>/ruta | tcp:<host>:<puerto>>   (healthcheck)
'use strict';

const net = require('net');

const [a, b, c] = process.argv.slice(2);
if (a === '--salud') {
  const fin = (ok) => process.exit(ok ? 0 : 1);
  setTimeout(() => fin(false), 4000).unref();
  if (b.startsWith('tcp:')) {
    const [, host, puerto] = b.split(':');
    const s = net.connect(Number(puerto), host, () => { s.destroy(); fin(true); });
    s.on('error', () => fin(false));
  } else {
    fetch(b).then((r) => fin(r.ok), () => fin(false));
  }
} else {
  net.createServer((cliente) => {
    const destino = net.connect(Number(c), b);
    const cerrar = () => { cliente.destroy(); destino.destroy(); };
    cliente.on('error', cerrar);
    destino.on('error', cerrar);
    cliente.pipe(destino);
    destino.pipe(cliente);
  }).listen(Number(a), '0.0.0.0');
  process.on('SIGTERM', () => process.exit(0));
}
