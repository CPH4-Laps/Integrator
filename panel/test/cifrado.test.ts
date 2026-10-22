import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as S from '../server/cifrado.js';
import * as C from '../src/cifrado.js';

// Vectores sinteticos (#915): token inventado, nunca el de .env.
const TOKEN = 'tokenSinteticoDePrueba_0123456789abcdefABCDEF';
const OTRO = 'otroTokenSinteticoDePrueba_9876543210zyxwvuZYX';
const METODO = 'GET';
const RUTA = '/api/estado?x=1';
const TS = '1761166800000';
const NONCE = 'AAAAAAAAAAAAAAAAAAAAAA';
const VACIO = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const utf8 = new TextEncoder();

test('derivacion HKDF v1: vector fijo y dos claves distintas', () => {
  const k = S.derivarClaves(TOKEN);
  assert.equal(k.auth.toString('hex'), '989f9d6000a2d576b9201e9a61f8f927091d36baf07f3cbe4a9ce6b495e43b64');
  assert.equal(k.cifrado.toString('hex'), 'ee731808cccf6e738fbeee6d0e50a678e8bb3958a6b73dcf7a763a6cbead8852');
  assert.notDeepEqual(k.auth, k.cifrado);
});

test('HMAC: vector fijo e igual en WebCrypto y node:crypto', async () => {
  const texto = S.textoFirma(METODO, RUTA, TS, NONCE, S.hashHex(Buffer.alloc(0)));
  assert.equal(texto, C.textoFirma(METODO, RUTA, TS, NONCE, await C.hashHex(new Uint8Array(0))));
  assert.equal(S.hashHex(Buffer.alloc(0)), VACIO);
  const servidor = S.firmar(S.derivarClaves(TOKEN).auth, texto);
  assert.equal(servidor, 'aZB8NO27JLuVmVtvLqf9L-urLJtPEcoLNhEg_r_TDwo');
  assert.equal(await C.firmar((await C.derivarClaves(TOKEN)).auth, texto), servidor);
});

test('textos de firma y AAD iguales en las dos implementaciones', () => {
  assert.equal(C.VERSION, S.VERSION);
  assert.equal(C.aadPeticion('POST', '/api/reglas', TS, NONCE), S.aadPeticion('POST', '/api/reglas', TS, NONCE));
  assert.equal(C.aadRespuesta('POST', '/api/reglas', TS, NONCE), S.aadRespuesta('POST', '/api/reglas', TS, NONCE));
  assert.notEqual(S.aadPeticion('GET', RUTA, TS, NONCE), S.aadRespuesta('GET', RUTA, TS, NONCE));
});

test('cifrado cruzado navegador -> servidor y servidor -> navegador', async () => {
  const sk = S.derivarClaves(TOKEN);
  const ck = await C.derivarClaves(TOKEN);
  const aad = S.aadRespuesta(METODO, RUTA, TS, NONCE);
  const claro = '{"modo":"pausado","nota":"dato sintético ñ"}';
  const delNavegador = await C.cifrar(ck.cifrado, utf8.encode(claro), aad);
  assert.equal(S.descifrar(sk.cifrado, Buffer.from(delNavegador), aad)?.toString('utf8'), claro);
  const delServidor = S.cifrar(sk.cifrado, Buffer.from(claro, 'utf8'), aad);
  assert.equal(new TextDecoder().decode(await C.descifrar(ck.cifrado, new Uint8Array(delServidor), aad)), claro);
  assert.equal(delServidor.includes(Buffer.from('pausado')), false);
});

test('IV aleatorio de 96 bits por mensaje', () => {
  const k = S.derivarClaves(TOKEN).cifrado;
  const a = S.cifrar(k, Buffer.from('igual'), 'aad');
  const b = S.cifrar(k, Buffer.from('igual'), 'aad');
  assert.equal(a.length, 12 + 5 + 16);
  assert.notDeepEqual(a.subarray(0, 12), b.subarray(0, 12));
  assert.notDeepEqual(a, b);
});

test('texto cifrado alterado, AAD distinta o clave de otro token: no se descifra', async () => {
  const k = S.derivarClaves(TOKEN).cifrado;
  const aad = S.aadRespuesta(METODO, RUTA, TS, NONCE);
  const c = S.cifrar(k, Buffer.from('{"ok":true}'), aad);
  for (const i of [0, 12, c.length - 1]) {
    const alterado = Buffer.from(c);
    alterado[i] = alterado[i]! ^ 0x01;
    assert.equal(S.descifrar(k, alterado, aad), null, `byte ${i}`);
    await assert.rejects(C.descifrar((await C.derivarClaves(TOKEN)).cifrado, new Uint8Array(alterado), aad));
  }
  assert.equal(S.descifrar(k, c, S.aadRespuesta(METODO, '/api/etiquetas', TS, NONCE)), null);
  assert.equal(S.descifrar(k, c, S.aadPeticion(METODO, RUTA, TS, NONCE)), null);
  assert.equal(S.descifrar(S.derivarClaves(OTRO).cifrado, c, aad), null);
  assert.equal(S.descifrar(k, c.subarray(0, 20), aad), null);
  // Etiqueta GCM recortada a 4 bytes: con authTagLength fijo en 16 no se acepta.
  assert.equal(S.descifrar(k, Buffer.concat([c.subarray(0, c.length - 16), c.subarray(c.length - 16, c.length - 12)]), aad), null);
});

async function peticion(token: string, metodo: string, ruta: string, ts: string, cuerpo: Uint8Array) {
  const k = await C.derivarClaves(token);
  const nonce = C.nuevoNonce();
  return { metodo, ruta, ts, nonce, firma: await C.firmar(k.auth, C.textoFirma(metodo, ruta, ts, nonce, await C.hashHex(cuerpo))), cuerpo: Buffer.from(cuerpo) };
}

test('verificacion: valida, HMAC incorrecto, timestamp viejo o futuro, nonce repetido, ruta o cuerpo cambiados', async () => {
  const claves = S.derivarClaves(TOKEN);
  const ahora = 1_761_166_800_000;
  const nonces = new S.Nonces(2 * S.VENTANA_MS, 100);
  const buena = await peticion(TOKEN, 'POST', '/api/reglas', String(ahora), utf8.encode('cifrado-sintetico'));
  assert.deepEqual(S.verificarPeticion(claves, buena, nonces, ahora + 5_000), { ok: true, ts: buena.ts, nonce: buena.nonce });
  assert.deepEqual(S.verificarPeticion(claves, buena, nonces, ahora + 6_000), { ok: false, motivo: 'repetido' });

  const ajena = await peticion(OTRO, 'GET', RUTA, String(ahora), new Uint8Array(0));
  assert.deepEqual(S.verificarPeticion(claves, ajena, nonces, ahora), { ok: false, motivo: 'firma' });

  const vieja = await peticion(TOKEN, 'GET', RUTA, String(ahora - 61_000), new Uint8Array(0));
  assert.deepEqual(S.verificarPeticion(claves, vieja, nonces, ahora), { ok: false, motivo: 'reloj' });
  const futura = await peticion(TOKEN, 'GET', RUTA, String(ahora + 61_000), new Uint8Array(0));
  assert.deepEqual(S.verificarPeticion(claves, futura, nonces, ahora), { ok: false, motivo: 'reloj' });

  const otraRuta = await peticion(TOKEN, 'GET', RUTA, String(ahora), new Uint8Array(0));
  assert.deepEqual(S.verificarPeticion(claves, { ...otraRuta, ruta: '/api/etiquetas' }, nonces, ahora), { ok: false, motivo: 'firma' });
  assert.deepEqual(S.verificarPeticion(claves, { ...otraRuta, metodo: 'POST' }, nonces, ahora), { ok: false, motivo: 'firma' });
  const otroCuerpo = await peticion(TOKEN, 'POST', '/api/reglas', String(ahora), utf8.encode('a'));
  assert.deepEqual(S.verificarPeticion(claves, { ...otroCuerpo, cuerpo: Buffer.from('b') }, nonces, ahora), { ok: false, motivo: 'firma' });
  // Las rechazadas por firma no gastan su nonce: la original sigue valiendo.
  assert.equal(S.verificarPeticion(claves, otraRuta, nonces, ahora).ok, true);

  for (const malo of [{ ts: undefined }, { ts: '123' }, { nonce: 'corto' }, { firma: 'x'.repeat(42) }, { firma: undefined }]) {
    assert.deepEqual(S.verificarPeticion(claves, { ...buena, ...malo }, nonces, ahora), { ok: false, motivo: 'formato' });
  }
});

test('cache de nonces: caduca y tiene tope', () => {
  const n = new S.Nonces(1_000, 2);
  assert.equal(n.registrar('a', 0), 'ok');
  assert.equal(n.registrar('a', 500), 'repetido');
  assert.equal(n.registrar('b', 500), 'ok');
  assert.equal(n.registrar('c', 600), 'lleno');
  assert.equal(n.registrar('c', 1_200), 'ok');
  assert.equal(n.registrar('d', 1_300), 'lleno');
  assert.equal(n.registrar('a', 1_600), 'ok');
});
