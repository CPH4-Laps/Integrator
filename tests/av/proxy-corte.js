// Uso (solo dentro de un contenedor): node proxy-corte.js <puerto> <host destino> <puerto destino> <cortes> <log> [segundos]
// Proxy TCP para la prueba de #231: reenvía cada conexión a clamav-rest, salvo las <cortes> primeras peticiones POST,
// que corta con un RST en cuanto llegan sus cabeceras, sin leer el cuerpo. El cliente, que sigue enviando el
// archivo, recibe EPIPE o ECONNRESET, como cuando clamav-rest cerraba una conexión keep-alive reutilizada.
// Escribe una línea JSON por conexión en <log> (método, ruta, cabecera Connection y si se cortó) y termina solo
// pasados [segundos] (300 por defecto).
'use strict';

const fs = require('fs');
const net = require('net');

const [puerto, host, puertoDestino, cortes, log, segundos = '300'] = process.argv.slice(2);
if (!fs.existsSync('/.dockerenv') && !fs.existsSync('/run/.containerenv')) {
  console.error('proxy-corte.js solo se ejecuta dentro de un contenedor');
  process.exit(1);
}
let pendientes = Number(cortes);
let numero = 0;

net.createServer((cliente) => {
  const n = ++numero;
  let recibido = Buffer.alloc(0);
  const alLlegar = (trozo) => {
    recibido = Buffer.concat([recibido, trozo]);
    const fin = recibido.indexOf('\r\n\r\n');
    if (fin < 0) return;
    cliente.off('data', alLlegar);
    cliente.pause();
    const [linea, ...cabeceras] = recibido.subarray(0, fin).toString('latin1').split('\r\n');
    const [metodo, ruta] = linea.split(' ');
    const connection = cabeceras.find((c) => /^connection:/i.test(c))?.split(':')[1].trim() ?? null;
    const cortar = metodo === 'POST' && pendientes > 0;
    fs.appendFileSync(log, `${JSON.stringify({ n, metodo, ruta, connection, cortada: cortar })}\n`);
    if (cortar) {
      pendientes--;
      cliente.resetAndDestroy();
      return;
    }
    const destino = net.connect(Number(puertoDestino), host, () => {
      destino.write(recibido);
      cliente.pipe(destino).pipe(cliente);
    });
    destino.on('error', () => cliente.destroy());
    cliente.on('error', () => destino.destroy());
  };
  cliente.on('data', alLlegar);
  cliente.on('error', () => {});
}).listen(Number(puerto), '127.0.0.1', () => fs.appendFileSync(log, `${JSON.stringify({ escuchando: Number(puerto), cortes: Number(cortes) })}\n`));

setTimeout(() => process.exit(0), Number(segundos) * 1000).unref();
