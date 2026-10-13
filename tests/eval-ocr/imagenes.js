'use strict';
// Operaciones deterministas sobre lienzos en escala de grises ({ancho, alto, px: Uint8Array}, los de
// scripts/fake-mail/binarios.js) para simular escaneos y fotos: tinta irregular, giro, ruido, desenfoque, contraste,
// reducción, perspectiva y sombreado. Sin dependencias: la misma semilla da siempre los mismos bytes.

const b = require('../../scripts/fake-mail/binarios');

// PRNG mulberry32: determinista y suficiente para ruido visual.
function azar(semilla) {
  let s = semilla >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const semillaDe = (texto) => [...String(texto)].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261);
const gauss = (r) => Math.sqrt(-2 * Math.log(r() || 1e-9)) * Math.cos(2 * Math.PI * r());
const recortar = (v) => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));
const nuevo = (ancho, alto, fondo) => b.lienzo(ancho, alto, fondo);
const copia = (l) => ({ ancho: l.ancho, alto: l.alto, px: Uint8Array.from(l.px) });

// Muestra bilineal; fuera del lienzo devuelve `fuera`.
function muestra(l, x, y, fuera) {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  if (x0 < 0 || y0 < 0 || x0 >= l.ancho - 1 || y0 >= l.alto - 1) {
    const xi = Math.round(x);
    const yi = Math.round(y);
    return xi >= 0 && yi >= 0 && xi < l.ancho && yi < l.alto ? l.px[yi * l.ancho + xi] : fuera;
  }
  const fx = x - x0;
  const fy = y - y0;
  const p = (i, j) => l.px[(y0 + j) * l.ancho + x0 + i];
  return (p(0, 0) * (1 - fx) + p(1, 0) * fx) * (1 - fy) + (p(0, 1) * (1 - fx) + p(1, 1) * fx) * fy;
}

// Texto con «tinta» de escáner: cada carácter con su intensidad y un desplazamiento vertical de ±1 px, y cada punto
// del glifo con algo de variación. Después conviene un desenfoque leve para suavizar los bordes.
function textoTinta(l, x, y, cadena, escala, tinta, r) {
  const sub = nuevo(5, 7, 0);
  let cx = x;
  for (const ch of cadena) {
    const base = tinta + (r() - 0.5) * 30;
    const dy = Math.round((r() - 0.5) * 2);
    sub.px.fill(0);
    b.texto(sub, 0, 0, ch, 1, 255);
    for (let j = 0; j < 7; j++) {
      for (let i = 0; i < 5; i++) {
        if (!sub.px[j * 5 + i]) continue;
        const v = recortar(base + (r() - 0.5) * 24);
        b.rectangulo(l, cx + i * escala, y + dy + j * escala, escala, escala, v);
      }
    }
    cx += 6 * escala;
  }
}

function desenfocar(l, radio = 1, pasadas = 1) {
  let a = copia(l);
  for (let k = 0; k < pasadas; k++) {
    const h = copia(a);
    for (let j = 0; j < a.alto; j++) {
      for (let i = 0; i < a.ancho; i++) {
        let s = 0;
        let n = 0;
        for (let d = -radio; d <= radio; d++) {
          const x = i + d;
          if (x >= 0 && x < a.ancho) { s += a.px[j * a.ancho + x]; n++; }
        }
        h.px[j * a.ancho + i] = Math.round(s / n);
      }
    }
    const v = copia(h);
    for (let j = 0; j < a.alto; j++) {
      for (let i = 0; i < a.ancho; i++) {
        let s = 0;
        let n = 0;
        for (let d = -radio; d <= radio; d++) {
          const y = j + d;
          if (y >= 0 && y < a.alto) { s += h.px[y * a.ancho + i]; n++; }
        }
        v.px[j * a.ancho + i] = Math.round(s / n);
      }
    }
    a = v;
  }
  return a;
}

// Ruido gaussiano de desviación `sigma` y motas (puntos negros o blancos) en una fracción `motas` de los píxeles.
function ruido(l, { sigma = 0, motas = 0, semilla = 1 } = {}) {
  const r = azar(semilla);
  const a = copia(l);
  for (let k = 0; k < a.px.length; k++) {
    let v = a.px[k] + (sigma ? gauss(r) * sigma : 0);
    if (motas && r() < motas) v = r() < 0.5 ? 20 : 250;
    a.px[k] = recortar(v);
  }
  return a;
}

// Lleva el negro a `negro` y el blanco a `blanco` (poco contraste: papel gris y tinta desvaída).
function contraste(l, negro, blanco) {
  const a = copia(l);
  for (let k = 0; k < a.px.length; k++) a.px[k] = recortar(negro + (a.px[k] / 255) * (blanco - negro));
  return a;
}

// Giro de `grados` alrededor del centro; el lienzo crece para que no se corte nada.
function girar(l, grados, fondo) {
  const t = (grados * Math.PI) / 180;
  const c = Math.cos(t);
  const s = Math.sin(t);
  const ancho = Math.ceil(Math.abs(l.ancho * c) + Math.abs(l.alto * s));
  const alto = Math.ceil(Math.abs(l.ancho * s) + Math.abs(l.alto * c));
  const a = nuevo(ancho, alto, fondo);
  for (let j = 0; j < alto; j++) {
    for (let i = 0; i < ancho; i++) {
      const dx = i - ancho / 2;
      const dy = j - alto / 2;
      a.px[j * ancho + i] = recortar(muestra(l, c * dx + s * dy + l.ancho / 2, -s * dx + c * dy + l.alto / 2, fondo));
    }
  }
  return a;
}

// Reducción por promedio de área (factor < 1): simula un escaneo a baja resolución.
function reducir(l, factor) {
  const ancho = Math.max(1, Math.round(l.ancho * factor));
  const alto = Math.max(1, Math.round(l.alto * factor));
  const a = nuevo(ancho, alto, 255);
  for (let j = 0; j < alto; j++) {
    const y0 = Math.floor(j / factor);
    const y1 = Math.max(y0 + 1, Math.floor((j + 1) / factor));
    for (let i = 0; i < ancho; i++) {
      const x0 = Math.floor(i / factor);
      const x1 = Math.max(x0 + 1, Math.floor((i + 1) / factor));
      let s = 0;
      let n = 0;
      for (let y = y0; y < Math.min(y1, l.alto); y++) for (let x = x0; x < Math.min(x1, l.ancho); x++) { s += l.px[y * l.ancho + x]; n++; }
      a.px[j * ancho + i] = Math.round(s / Math.max(n, 1));
    }
  }
  return a;
}

// Foto de una hoja sobre una mesa: borde oscuro, la hoja en trapecio (más estrecha arriba, `estrechez`), luz que
// cae de izquierda a derecha y viñeteado.
function foto(l, { estrechez = 0.08, mesa = 70, borde = 40, luz = 0.3 } = {}) {
  const ancho = l.ancho + borde * 2;
  const alto = l.alto + borde * 2;
  const a = nuevo(ancho, alto, mesa);
  for (let j = 0; j < alto; j++) {
    const v = (j - borde) / l.alto;
    const escala = 1 - estrechez * (1 - Math.min(Math.max(v, 0), 1));
    for (let i = 0; i < ancho; i++) {
      const u = (i - ancho / 2) / escala + l.ancho / 2;
      let p = v >= 0 && v <= 1 && u >= 0 && u < l.ancho ? muestra(l, u, v * l.alto, mesa) : mesa;
      const dx = i / ancho - 0.5;
      const dy = j / alto - 0.5;
      p *= (1 - luz) + luz * (i / ancho);
      p *= 1 - 0.35 * (dx * dx + dy * dy);
      a.px[j * ancho + i] = recortar(p);
    }
  }
  return a;
}

// Elipse rellena (para las escenas sin texto de la visión).
function elipse(l, cx, cy, rx, ry, valor) {
  for (let j = Math.max(0, Math.floor(cy - ry)); j <= Math.min(l.alto - 1, Math.ceil(cy + ry)); j++) {
    for (let i = Math.max(0, Math.floor(cx - rx)); i <= Math.min(l.ancho - 1, Math.ceil(cx + rx)); i++) {
      const dx = (i - cx) / rx;
      const dy = (j - cy) / ry;
      if (dx * dx + dy * dy <= 1) l.px[j * l.ancho + i] = valor;
    }
  }
}

// Polígono convexo relleno (lista de [x, y] en orden).
function poligono(l, puntos, valor) {
  const ys = puntos.map((p) => p[1]);
  for (let j = Math.max(0, Math.floor(Math.min(...ys))); j <= Math.min(l.alto - 1, Math.ceil(Math.max(...ys))); j++) {
    const cortes = [];
    for (let k = 0; k < puntos.length; k++) {
      const [x1, y1] = puntos[k];
      const [x2, y2] = puntos[(k + 1) % puntos.length];
      if ((y1 <= j && y2 > j) || (y2 <= j && y1 > j)) cortes.push(x1 + ((j - y1) / (y2 - y1)) * (x2 - x1));
    }
    cortes.sort((x, y) => x - y);
    for (let k = 0; k + 1 < cortes.length; k += 2) {
      for (let i = Math.max(0, Math.ceil(cortes[k])); i <= Math.min(l.ancho - 1, Math.floor(cortes[k + 1])); i++) l.px[j * l.ancho + i] = valor;
    }
  }
}

// Degradado vertical de `arriba` a `abajo`.
function degradado(l, arriba, abajo) {
  for (let j = 0; j < l.alto; j++) {
    const v = recortar(arriba + ((abajo - arriba) * j) / Math.max(l.alto - 1, 1));
    l.px.fill(v, j * l.ancho, (j + 1) * l.ancho);
  }
}

module.exports = {
  azar, semillaDe, textoTinta, desenfocar, ruido, contraste, girar, reducir, foto, elipse, poligono, degradado, copia,
};
