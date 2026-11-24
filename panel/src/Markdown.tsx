import type { ReactNode } from 'react';

// Subconjunto de Markdown convertido a elementos de React (nunca innerHTML): titulos, listas, tablas, citas, codigo,
// negrita, cursiva, codigo en linea y enlaces http(s) o al visor local del correo (/correo/<id>, #981).
function enLinea(texto: string, clave: string): ReactNode[] {
  const salida: ReactNode[] = [];
  const patron = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\s][^*]*\*)|(\[[^\]]+\]\((https?:\/\/[^\s)]+|\/correo\/(?:[0-9]{1,18}|sin-copia)(?:\?error=1)?)\))/g;
  let ultimo = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = patron.exec(texto))) {
    if (m.index > ultimo) salida.push(texto.slice(ultimo, m.index));
    const k = `${clave}-${i++}`;
    const t = m[0];
    if (m[1]) salida.push(<code key={k}>{t.slice(1, -1)}</code>);
    else if (m[2]) salida.push(<strong key={k}>{t.slice(2, -2)}</strong>);
    else if (m[3]) salida.push(<em key={k}>{t.slice(1, -1)}</em>);
    else if (m[4] && m[5]) {
      const etiqueta = t.slice(1, t.indexOf(']('));
      salida.push(
        <a key={k} href={m[5]} target="_blank" rel="noopener noreferrer">
          {etiqueta}
        </a>,
      );
    }
    ultimo = m.index + t.length;
  }
  if (ultimo < texto.length) salida.push(texto.slice(ultimo));
  return salida;
}

const celdas = (linea: string) =>
  linea
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());

export function Markdown({ texto }: { texto: string }) {
  const lineas = texto.replace(/\r\n?/g, '\n').split('\n');
  const bloques: ReactNode[] = [];
  let i = 0;
  let b = 0;
  while (i < lineas.length) {
    const linea = lineas[i]!;
    const k = `b${b++}`;
    if (/^```/.test(linea)) {
      const codigo: string[] = [];
      i++;
      while (i < lineas.length && !/^```/.test(lineas[i]!)) codigo.push(lineas[i++]!);
      i++;
      bloques.push(
        <pre key={k}>
          <code>{codigo.join('\n')}</code>
        </pre>,
      );
      continue;
    }
    const titulo = /^(#{1,4})\s+(.*)$/.exec(linea);
    if (titulo) {
      const nivel = Math.min(titulo[1]!.length + 1, 5);
      const contenido = enLinea(titulo[2]!, k);
      bloques.push(
        nivel === 2 ? <h2 key={k}>{contenido}</h2> : nivel === 3 ? <h3 key={k}>{contenido}</h3> : nivel === 4 ? <h4 key={k}>{contenido}</h4> : <h5 key={k}>{contenido}</h5>,
      );
      i++;
      continue;
    }
    if (/^\s*\|/.test(linea) && i + 1 < lineas.length && /^\s*\|?\s*:?-{3,}/.test(lineas[i + 1]!)) {
      const cabecera = celdas(linea);
      i += 2;
      const filas: string[][] = [];
      while (i < lineas.length && /^\s*\|/.test(lineas[i]!)) filas.push(celdas(lineas[i++]!));
      bloques.push(
        <div key={k} className="tabla-envoltura">
          <table>
            <thead>
              <tr>
                {cabecera.map((c, j) => (
                  <th key={j} scope="col">
                    {enLinea(c, `${k}h${j}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {filas.map((f, r) => (
                <tr key={r}>
                  {f.map((c, j) => (
                    <td key={j}>{enLinea(c, `${k}r${r}c${j}`)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }
    if (/^\s*([-*+]|\d+\.)\s+/.test(linea)) {
      const ordenada = /^\s*\d+\./.test(linea);
      const items: string[] = [];
      while (i < lineas.length && /^\s*([-*+]|\d+\.)\s+/.test(lineas[i]!)) items.push(lineas[i++]!.replace(/^\s*([-*+]|\d+\.)\s+/, ''));
      const lis = items.map((t, j) => <li key={j}>{enLinea(t, `${k}i${j}`)}</li>);
      bloques.push(ordenada ? <ol key={k}>{lis}</ol> : <ul key={k}>{lis}</ul>);
      continue;
    }
    if (/^>\s?/.test(linea)) {
      const citas: string[] = [];
      while (i < lineas.length && /^>\s?/.test(lineas[i]!)) citas.push(lineas[i++]!.replace(/^>\s?/, ''));
      bloques.push(<blockquote key={k}>{enLinea(citas.join(' '), k)}</blockquote>);
      continue;
    }
    if (/^\s*$/.test(linea)) {
      i++;
      continue;
    }
    const parrafo: string[] = [];
    while (i < lineas.length && !/^\s*$/.test(lineas[i]!) && !/^(#{1,4}\s|```|>|\s*([-*+]|\d+\.)\s+|\s*\|)/.test(lineas[i]!)) parrafo.push(lineas[i++]!);
    if (parrafo.length === 0) parrafo.push(lineas[i++]!);
    bloques.push(<p key={k}>{enLinea(parrafo.join(' '), k)}</p>);
  }
  return <div className="markdown">{bloques}</div>;
}
