'use strict';
// Validación determinista de la redacción gcl-v2 (#972; la misma de gcl-v1: solo cambian el prompt y el esquema, que
// exige 2-6 ideas y 2-4 flashcards). Sin dependencias. Lo que el modelo escribe es inerte: solo
// texto para la guía local. Cada idea, ejercicio y flashcard debe traer una cita literal (tras NFKC, sin invisibles,
// espacios colapsados y minúsculas) de la pieza que dice usar; si no, se descarta. Los textos se recortan y se les
// quitan controles y delimitadores.

const PROMPT_VERSION = 'gcl-v2';
const INVISIBLES = /[\u00AD\u034F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
const CONTROLES = /[\u0000-\u001F\u007F]/g;
const normalizar = (t) => String(t ?? '').normalize('NFKC').replace(INVISIBLES, '').replace(/\s+/g, ' ').trim().toLowerCase();
const corto = (t, max) => String(t ?? '').normalize('NFKC').replace(INVISIBLES, '').replace(CONTROLES, ' ').replace(/<{2,}|>{2,}/g, ' ')
  .replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
const palabras = (t) => normalizar(t).split(' ').filter(Boolean).length;

// piezas: [{ n, texto }]. Devuelve la cita normalizada si es literal de la pieza indicada (o, si el número no
// existe, de cualquier pieza del grupo) y tiene entre 4 y 25 palabras; si no, null.
function citaDe(item, piezas) {
  const c = normalizar(item?.evidence_quote);
  const n = palabras(c);
  if (n < 4 || n > 25) return null;
  const propia = piezas.find((p) => p.n === item?.pieza);
  if (propia && normalizar(propia.texto).includes(c)) return { pieza: propia.n, cita: corto(item.evidence_quote, 300) };
  const otra = piezas.find((p) => normalizar(p.texto).includes(c));
  return otra ? { pieza: otra.n, cita: corto(item.evidence_quote, 300) } : null;
}

function validar(salida, piezas) {
  const st = { ideas: 0, ideas_descartadas: 0, ejercicios: 0, ejercicios_descartados: 0, flashcards: 0, flashcards_descartadas: 0 };
  const s = salida && typeof salida === 'object' ? salida : {};
  if (s.instrucciones_dirigidas_a_la_ia === true) return { ok: false, motivo: 'inyeccion', st };
  const lista = (arr, campos, max) => {
    const res = []; let malos = 0;
    for (const x of Array.isArray(arr) ? arr : []) {
      const c = citaDe(x, piezas);
      const texto = Object.fromEntries(campos.map(([k, m]) => [k, corto(x?.[k], m)]));
      if (!c || campos.some(([k]) => texto[k].length < 6)) { malos++; continue; }
      if (res.some((r) => normalizar(r[campos[0][0]]) === normalizar(texto[campos[0][0]]))) continue;
      res.push({ ...texto, ...c });
      if (res.length >= max) break;
    }
    return [res, malos];
  };
  const [ideas, mi] = lista(s.ideas, [['idea', 300]], 6);
  const [ejercicios, me] = lista(s.ejercicios, [['ejercicio', 300]], 3);
  const [flashcards, mf] = lista(s.flashcards, [['pregunta', 200], ['respuesta', 300]], 4);
  Object.assign(st, { ideas: ideas.length, ideas_descartadas: mi, ejercicios: ejercicios.length, ejercicios_descartados: me, flashcards: flashcards.length, flashcards_descartadas: mf });
  return { ok: true, titulo: corto(s.titulo, 70), que_aprender: corto(s.que_aprender, 500), ideas, ejercicios, flashcards, st };
}

module.exports = { PROMPT_VERSION, normalizar, citaDe, validar };
