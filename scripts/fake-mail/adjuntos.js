// Escenarios con adjuntos (HU #13): binarios fake y estado esperado de cada adjunto según las
// secciones 5.1 y 5.2 de docs/plan-adjuntos-ia.md y la decisión D2 (las imágenes inline no cuentan).
'use strict';

const b = require('./binarios');

const MIB = 1024 * 1024;

// Imagen tipo logo: texto en una banda y una franja de textura que fija su peso (>= 2 KB, para no
// confundirse con un píxel de seguimiento).
function logo(azar, etiqueta, ancho, alto, lineas) {
  const l = b.lienzo(ancho, alto, 255);
  b.rectangulo(l, 0, 0, ancho, 4, 40);
  lineas.forEach((t, i) => b.texto(l, 8, 12 + i * 18, t, 2, 20));
  b.ruido(l, 0, alto - 10, ancho, 10, (k) => azar.byte(`${etiqueta}:ruido`, k));
  return b.png(l);
}

function icono(azar, etiqueta, lado, filasRuido) {
  const l = b.lienzo(lado, lado, 250);
  b.ruido(l, 0, 0, lado, filasRuido, (k) => azar.byte(`${etiqueta}:ruido`, k));
  if (lado >= 40) b.texto(l, 4, lado - 18, 'OK', 2, 0);
  return b.png(l);
}

function facturaPdf(azar, etiqueta, { numero, emision, vencimiento, conceptos, subtotal, iva, total }, opciones = {}) {
  const lineas = [
    { x: 50, y: 790, tam: 16, negrita: true, texto: 'Suministros Ficticios S.A.S.' },
    { x: 50, y: 772, texto: 'NIT 900.000.001-0 (ficticio) · Calle Falsa 123, Bogotá' },
    { x: 380, y: 790, tam: 12, negrita: true, texto: `Factura electrónica ${numero}` },
    { x: 380, y: 772, texto: `Fecha de emisión: ${emision}` },
    { x: 380, y: 758, texto: `Fecha de vencimiento: ${vencimiento}` },
    { x: 50, y: 730, texto: 'Cliente: Cuenta Fake Gmail · fake.gmail@example.test' },
    { x: 55, y: 700, negrita: true, texto: 'Concepto' },
    { x: 330, y: 700, negrita: true, texto: 'Cantidad' },
    { x: 400, y: 700, negrita: true, texto: 'Valor unitario' },
    { x: 490, y: 700, negrita: true, texto: 'Valor (COP)' },
  ];
  const rayas = [[50, 715, 545, 715], [50, 695, 545, 695]];
  conceptos.forEach(([concepto, cantidad, unitario, valor], i) => {
    const y = 680 - i * 18;
    lineas.push({ x: 55, y, texto: concepto }, { x: 345, y, texto: String(cantidad) }, { x: 400, y, texto: unitario }, { x: 490, y, texto: valor });
  });
  const yTot = 680 - conceptos.length * 18 - 10;
  rayas.push([50, yTot + 12, 545, yTot + 12]);
  lineas.push(
    { x: 400, y: yTot - 4, texto: 'Subtotal' }, { x: 490, y: yTot - 4, texto: subtotal },
    { x: 400, y: yTot - 22, texto: 'IVA 19 %' }, { x: 490, y: yTot - 22, texto: iva },
    { x: 400, y: yTot - 40, negrita: true, texto: 'Total a pagar' }, { x: 490, y: yTot - 40, negrita: true, texto: `${total} COP` },
    { x: 50, y: 120, texto: 'Documento ficticio generado para pruebas de mailhub. No tiene validez tributaria.' },
  );
  return b.pdfTexto({ lineas, rayas }, { id: azar.hex(`${etiqueta}:pdfid`, 32), ...opciones });
}

function escaneoPdf(azar) {
  const l = b.lienzo(500, 700, 246);
  b.rectangulo(l, 20, 20, 460, 3, 60);
  [
    'SUMINISTROS FICTICIOS SAS', 'NIT 900.000.001-0', '', 'FACTURA FE-2026-0102', 'FECHA: 16/10/2026',
    'VENCE: 15/11/2026', '', 'SERVICIO DE ASEO OCTUBRE', 'SUBTOTAL: 1.000.000,00', 'IVA 19%: 190.000,00',
    'TOTAL: $ 1.190.000,00', '', 'DOCUMENTO FICTICIO',
  ].forEach((t, i) => b.texto(l, 40, 50 + i * 34, t, 3, 25));
  return b.pdfImagen(l, { id: azar.hex('ADJ-PDF-ESCANEADO-01:pdfid', 32) });
}

function reciboJpeg() {
  const l = b.lienzo(400, 260, 238);
  b.rectangulo(l, 10, 10, 380, 2, 90);
  [
    'TIENDA LA 14 FICTICIA', 'RECIBO DE CAJA NO. 0815', 'FECHA: 15/10/2026 18:42', '',
    'CAFE 500 G      $ 21.900', 'PAN TAJADO      $  8.500', 'LECHE 1 L       $ 15.500', '', 'TOTAL           $ 45.900',
  ].forEach((t, i) => b.texto(l, 20, 24 + i * 24, t, 2, 30));
  return b.jpegGris(l, 90);
}

function archivoGrande(bytes) {
  const cabecera = Buffer.from('%PDF-1.4\n% relleno ficticio para probar el tope de 25 MiB\n', 'latin1');
  return Buffer.concat([cabecera, Buffer.alloc(bytes - cabecera.length, 0x20)]);
}

const FACTURA_0101 = {
  numero: 'FE-2026-0101', emision: '15/10/2026', vencimiento: '14/11/2026',
  conceptos: [['Resmas de papel carta (caja x 10)', 2, '180.000,00', '360.000,00'], ['Tóner negro referencia T-100', 3, '580.000,00', '1.740.000,00']],
  subtotal: '2.100.000,00', iva: '399.000,00', total: '2.499.000,00',
};
const MONTOS_0101 = [
  { concepto: 'subtotal', valor: '2100000.00', moneda: 'COP', texto: '2.100.000,00' },
  { concepto: 'iva', valor: '399000.00', moneda: 'COP', texto: '399.000,00' },
  { concepto: 'total', valor: '2499000.00', moneda: 'COP', texto: '2.499.000,00' },
];
const FECHAS_0101 = [
  { concepto: 'emision', valor: '2026-10-15', texto: '15/10/2026' },
  { concepto: 'vencimiento', valor: '2026-11-14', texto: '14/11/2026' },
];

const ORDEN_077 = {
  numero: 'OC-2026-077', emision: '15/10/2026', vencimiento: '30/10/2026',
  conceptos: [['Sillas ergonómicas modelo ficticio', 6, '500.000,00', '3.000.000,00']],
  subtotal: '3.000.000,00', iva: '570.000,00', total: '3.570.000,00',
};

const FACTURA_0103 = {
  numero: 'FE-2026-0103', emision: '17/10/2026', vencimiento: '16/11/2026',
  conceptos: [['Mantenimiento de impresoras', 1, '750.000,00', '750.000,00']],
  subtotal: '750.000,00', iva: '142.500,00', total: '892.500,00',
};

const REGLA_FACTURAS_GMAIL = (de, asunto) => ({
  regla: 'facturas', tags: ['factura'], notificaciones: [`Factura de ${de}: ${asunto}`],
  acciones: [{ action: 'add_labels', payload: { labelIds: ['IMPORTANT'] } }],
});
const REGLA_FACTURAS_OUTLOOK = (de, asunto) => ({
  regla: 'facturas', tags: ['factura'], notificaciones: [`Factura de ${de}: ${asunto}`],
  acciones: [{ action: 'add_labels', payload: { categories: ['Facturas'] } }],
});
const SIN_REGLA = { regla: null, tags: [], notificaciones: [], acciones: [] };

// Estados finales esperados (secciones 5.1 y 5.2). ruta: cómo se extrae el texto si llega a extraerse.
const extraido = (ruta, extra = {}) => ({ estado: 'extracted', motivo: null, ruta, ...extra });
const omitido = (motivo) => ({ estado: 'skipped', motivo, ruta: null });
const bloqueado = (motivo) => ({ estado: 'blocked', motivo, ruta: null });
const inescaneable = (motivo) => ({ estado: 'unscannable', motivo, ruta: null });

function escenariosAdjuntos(azar, CUENTAS) {
  const pdf0101 = facturaPdf(azar, 'ADJ-PDF-01', FACTURA_0101);
  const pdfOrden = facturaPdf(azar, 'ADJ-CID-NOMBRE-01', ORDEN_077);
  const logoMarca = logo(azar, 'logo-marca', 300, 100, ['MARCA FICTICIA', 'COMUNICACIONES']);
  const logoProveedor = logo(azar, 'logo-proveedor', 240, 80, ['SUMINISTROS', 'FICTICIOS SAS']);
  const firmaEmpresa = logo(azar, 'firma-empresa', 240, 80, ['EMPRESA FICTICIA', 'BOLETIN INTERNO']);
  const pixel = b.png(b.lienzo(1, 1), { rgba: [255, 255, 255, 0] });
  const icono48 = icono(azar, 'icono-48', 48, 48);
  const icono200 = icono(azar, 'icono-200', 200, 40);
  const imagen201 = icono(azar, 'imagen-201', 201, 40);
  const iconoFirma = icono(azar, 'icono-firma', 48, 48);
  const relleno = (etiqueta) => (i) => azar.byte(etiqueta, i);

  const imagenInline = (nombre, datos, cid, esperado, dimensiones) => ({
    nombre, mime: 'image/png', datos, inline: true, cid, dimensiones, ...esperado,
  });

  const marca = { nombre: 'Marca Ficticia', direccion: 'comunicaciones@marca-ficticia.example.test' };
  const proveedor = { nombre: 'Suministros Ficticios', direccion: 'facturacion@suministros-ficticios.example.test' };
  const cidMarca = 'logo-marca@marca-ficticia.example.test';
  const htmlMarca = (titulo, parrafo) => `<html><body><img src="cid:${cidMarca}" alt="Marca Ficticia" width="300" height="100">`
    + `<h2>${titulo}</h2><p>${parrafo}</p></body></html>`;
  const cidProveedor = 'logo@suministros-ficticios.example.test';

  return [
    {
      id: 'ADJ-PDF-01',
      tarea: 14,
      descripcion: 'Gmail con un PDF con capa de texto: factura con tabla, subtotal, IVA 19 % y total en COP.',
      cuenta: CUENTAS.gmail,
      de: proveedor,
      asunto: 'Factura electrónica FE-2026-0101',
      texto: 'Buenos días:\n\nAdjuntamos la factura electrónica FE-2026-0101 en PDF.\n\nSuministros Ficticios S.A.S.\n',
      adjuntos: [{
        nombre: 'factura-FE-2026-0101.pdf', mime: 'application/pdf', datos: pdf0101,
        ...extraido('tika_texto', { paginas: 1, montos: MONTOS_0101, fechas: FECHAS_0101 }),
      }],
      esperado: { has_attachments: true, ...REGLA_FACTURAS_GMAIL('Suministros Ficticios', 'Factura electrónica FE-2026-0101') },
    },
    {
      id: 'ADJ-PDF-ESCANEADO-01',
      tarea: 14,
      descripcion: 'Gmail con un PDF de una página que solo contiene una imagen (escaneo): sin capa de texto, va a OCR.',
      cuenta: CUENTAS.gmail,
      de: proveedor,
      asunto: 'Documento escaneado de la factura FE-2026-0102',
      texto: 'Hola:\n\nTe envío escaneada la factura FE-2026-0102.\n\nSuministros Ficticios S.A.S.\n',
      adjuntos: [{
        nombre: 'factura-FE-2026-0102-escaneada.pdf', mime: 'application/pdf', datos: escaneoPdf(azar),
        ...extraido('ocr', {
          paginas: 1,
          caracteres_capa_texto: 0,
          montos: [
            { concepto: 'subtotal', valor: '1000000.00', moneda: 'COP', texto: '1.000.000,00' },
            { concepto: 'iva', valor: '190000.00', moneda: 'COP', texto: '190.000,00' },
            { concepto: 'total', valor: '1190000.00', moneda: 'COP', texto: '$ 1.190.000,00' },
          ],
          fechas: [
            { concepto: 'emision', valor: '2026-10-16', texto: '16/10/2026' },
            { concepto: 'vencimiento', valor: '2026-11-15', texto: '15/11/2026' },
          ],
        }),
      }],
      esperado: { has_attachments: true, ...REGLA_FACTURAS_GMAIL('Suministros Ficticios', 'Documento escaneado de la factura FE-2026-0102') },
    },
    {
      id: 'ADJ-PIXEL-01',
      tarea: 15,
      descripcion: 'Gmail HTML con un PNG 1×1 inline (píxel de seguimiento): no cuenta como adjunto.',
      cuenta: CUENTAS.gmail,
      de: { nombre: 'Almacén Ficticio', direccion: 'promociones@almacen-ficticio.example.test' },
      asunto: 'Novedades de temporada',
      html: '<html><body><h2>Novedades de temporada</h2><p>Llegaron los nuevos productos de la colección ficticia.</p>'
        + '<img src="cid:pixel-0001@almacen-ficticio.example.test" width="1" height="1" alt=""></body></html>',
      texto: 'Novedades de temporada\n\nLlegaron los nuevos productos de la colección ficticia.\n',
      adjuntos: [imagenInline('pixel.png', pixel, 'pixel-0001@almacen-ficticio.example.test', omitido('tracking_pixel'), '1x1')],
      esperado: { has_attachments: false, ...SIN_REGLA },
    },
    ...[1, 2, 3].map((n) => ({
      id: `ADJ-LOGO-0${n}`,
      tarea: 15,
      descripcion: `Gmail HTML ${n}/3 del mismo remitente con el mismo logo PNG 300×100 inline`
        + (n === 1 ? '.' : ': el sha256 ya apareció en otro correo del mismo remitente → repeated_logo (sección 5.1).'),
      cuenta: CUENTAS.gmail,
      de: marca,
      asunto: ['Comunicado 1/3: horario de atención', 'Comunicado 2/3: nuevas sedes', 'Comunicado 3/3: encuesta de satisfacción'][n - 1],
      html: htmlMarca(['Horario de atención', 'Nuevas sedes', 'Encuesta de satisfacción'][n - 1],
        ['Atendemos de lunes a viernes de 8 a 17.', 'Abrimos dos sedes ficticias en el centro.', 'Cuéntanos cómo te atendimos.'][n - 1]),
      texto: ['Atendemos de lunes a viernes de 8 a 17.\n', 'Abrimos dos sedes ficticias en el centro.\n', 'Cuéntanos cómo te atendimos.\n'][n - 1],
      adjuntos: [imagenInline('logo-marca.png', logoMarca, cidMarca,
        n === 1 ? extraido('ocr') : omitido('repeated_logo'), '300x100')],
      esperado: { has_attachments: false, ...SIN_REGLA },
    })),
    {
      id: 'ADJ-ICONO-01',
      tarea: 15,
      descripcion: 'Gmail HTML con dos iconos inline: 48×48 (< 64 px) y 200×200 px de menos de 20 KB.',
      cuenta: CUENTAS.gmail,
      de: { nombre: 'Agenda Ficticia', direccion: 'avisos@agenda-ficticia.example.test' },
      asunto: 'Recordatorio con iconos',
      html: '<html><body><p><img src="cid:icono-48@agenda-ficticia.example.test" width="48" height="48"> Recordatorio de tu cita.</p>'
        + '<p><img src="cid:icono-200@agenda-ficticia.example.test" width="200" height="200"></p></body></html>',
      texto: 'Recordatorio de tu cita.\n',
      adjuntos: [
        imagenInline('icono-48.png', icono48, 'icono-48@agenda-ficticia.example.test', omitido('icon'), '48x48'),
        imagenInline('icono-200.png', icono200, 'icono-200@agenda-ficticia.example.test', omitido('icon'), '200x200'),
      ],
      esperado: { has_attachments: false, ...SIN_REGLA },
    },
    {
      id: 'ADJ-ICONO-02',
      tarea: 15,
      descripcion: 'Gmail HTML con una imagen inline de 201×201 px (< 20 KB): ya no es icono y se procesa.',
      cuenta: CUENTAS.gmail,
      de: { nombre: 'Agenda Ficticia', direccion: 'avisos@agenda-ficticia.example.test' },
      asunto: 'Plano de la sede',
      html: '<html><body><p>Así llegas a la sede ficticia:</p><img src="cid:plano-201@agenda-ficticia.example.test" width="201" height="201"></body></html>',
      texto: 'Así llegas a la sede ficticia.\n',
      adjuntos: [imagenInline('plano-201.png', imagen201, 'plano-201@agenda-ficticia.example.test', extraido('ocr'), '201x201')],
      esperado: { has_attachments: false, ...SIN_REGLA },
    },
    {
      id: 'ADJ-SOLO-INLINE-01',
      tarea: 15,
      descripcion: 'Gmail con solo una imagen inline (logo en la firma): has_attachments = false (D2).',
      cuenta: CUENTAS.gmail,
      de: proveedor,
      asunto: 'Cambio de horario de atención',
      html: '<html><body><p>Desde el lunes atendemos de 7 a 16.</p><p>Suministros Ficticios S.A.S.<br>'
        + `<img src="cid:${cidProveedor}" width="240" height="80"></p></body></html>`,
      texto: 'Desde el lunes atendemos de 7 a 16.\n\nSuministros Ficticios S.A.S.\n',
      adjuntos: [imagenInline('logo-suministros.png', logoProveedor, cidProveedor, extraido('ocr'), '240x80')],
      esperado: { has_attachments: false, ...SIN_REGLA },
    },
    {
      id: 'ADJ-INLINE-PDF-01',
      tarea: 15,
      descripcion: 'Gmail con logo inline y el mismo PDF de ADJ-PDF-01: has_attachments = true; el logo ya apareció en ADJ-SOLO-INLINE-01, '
        + 'del mismo remitente → repeated_logo, y el texto del PDF se reutiliza por sha256.',
      cuenta: CUENTAS.gmail,
      de: proveedor,
      asunto: 'Reenvío de la factura FE-2026-0101',
      html: '<html><body><p>Reenviamos la factura FE-2026-0101.</p><p>Suministros Ficticios S.A.S.<br>'
        + `<img src="cid:${cidProveedor}" width="240" height="80"></p></body></html>`,
      texto: 'Reenviamos la factura FE-2026-0101.\n\nSuministros Ficticios S.A.S.\n',
      adjuntos: [
        imagenInline('logo-suministros.png', logoProveedor, cidProveedor, omitido('repeated_logo'), '240x80'),
        { nombre: 'factura-FE-2026-0101.pdf', mime: 'application/pdf', datos: pdf0101,
          ...extraido('tika_texto', { reutiliza_texto_de: 'ADJ-PDF-01', montos: MONTOS_0101, fechas: FECHAS_0101 }) },
      ],
      esperado: { has_attachments: true, ...REGLA_FACTURAS_GMAIL('Suministros Ficticios', 'Reenvío de la factura FE-2026-0101') },
    },
    {
      id: 'ADJ-RECIBO-01',
      tarea: 15,
      descripcion: 'Gmail con la foto JPEG de un recibo con texto legible (monto y fecha) como adjunto normal.',
      cuenta: CUENTAS.gmail,
      de: { nombre: 'Tienda La 14 Ficticia', direccion: 'recibos@tienda-ficticia.example.test' },
      asunto: 'Tu recibo de compra 0815',
      texto: 'Gracias por tu compra. Adjuntamos la foto del recibo 0815.\n',
      adjuntos: [{
        nombre: 'recibo-0815.jpg', mime: 'image/jpeg', datos: reciboJpeg(), dimensiones: '400x260',
        ...extraido('ocr', {
          montos: [{ concepto: 'total', valor: '45900.00', moneda: 'COP', texto: '$ 45.900' }],
          fechas: [{ concepto: 'emision', valor: '2026-10-15', texto: '15/10/2026' }],
        }),
      }],
      esperado: { has_attachments: true, ...SIN_REGLA },
    },
    {
      id: 'ADJ-ICS-01',
      tarea: 15,
      descripcion: 'Gmail con solo un .ics adjunto (cita con fecha, hora y lugar): parser determinista, sin LLM.',
      cuenta: CUENTAS.gmail,
      de: { nombre: 'Agenda Ficticia', direccion: 'citas@agenda-ficticia.example.test' },
      asunto: 'Cita de mantenimiento el 20 de octubre',
      texto: 'Adjuntamos la cita de mantenimiento. Agrégala a tu calendario.\n',
      adjuntos: [{
        nombre: 'cita-mantenimiento.ics', mime: 'text/calendar',
        datos: b.ics({
          uid: 'cita-0001@agenda-ficticia.example.test', inicio: '20261020T150000Z', fin: '20261020T160000Z',
          resumen: 'Mantenimiento preventivo (ficticio)', lugar: 'Sala Ficticia 3, Edificio Ejemplo, Calle Falsa 123',
          descripcion: 'Cita fake para pruebas de mailhub.',
        }),
        ...extraido('ics', { fechas: [{ concepto: 'inicio', valor: '2026-10-20T10:00:00-05:00', texto: '20261020T150000Z' }] }),
      }],
      esperado: { has_attachments: true, ...SIN_REGLA },
    },
    {
      id: 'ADJ-DOCX-01',
      tarea: 16,
      descripcion: 'Outlook con un DOCX mínimo (OOXML) con una tabla de montos.',
      cuenta: CUENTAS.outlook,
      de: { nombre: 'Climatización Ficticia', direccion: 'ventas@climatizacion-ficticia.example.test' },
      asunto: 'Cotización COT-2026-031',
      texto: 'Buenas tardes:\n\nAdjunto la cotización COT-2026-031, válida hasta el 30/11/2026.\n\nClimatización Ficticia\n',
      adjuntos: [{
        nombre: 'cotizacion-COT-2026-031.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        datos: b.docx(['Cotización COT-2026-031 (ficticia)', 'Válida hasta el 30/11/2026.'], [
          ['Concepto', 'Cantidad', 'Valor (COP)'],
          ['Mantenimiento preventivo de aires acondicionados', '4', '4.800.000,00'],
          ['IVA 19 %', '', '912.000,00'],
          ['Total', '', '5.712.000,00'],
        ]),
        ...extraido('tika_xhtml', {
          montos: [
            { concepto: 'subtotal', valor: '4800000.00', moneda: 'COP', texto: '4.800.000,00' },
            { concepto: 'iva', valor: '912000.00', moneda: 'COP', texto: '912.000,00' },
            { concepto: 'total', valor: '5712000.00', moneda: 'COP', texto: '5.712.000,00' },
          ],
          fechas: [{ concepto: 'vencimiento', valor: '2026-11-30', texto: '30/11/2026' }],
        }),
      }],
      esperado: { has_attachments: true, ...SIN_REGLA },
    },
    {
      id: 'ADJ-XLSX-01',
      tarea: 16,
      descripcion: 'M365 con un XLSX mínimo (OOXML) con una tabla de montos y fechas.',
      cuenta: CUENTAS.m365,
      de: { nombre: 'Contabilidad Interna', direccion: 'contabilidad.interna@empresa-ficticia.example.test' },
      asunto: 'Resumen de montos de octubre',
      texto: 'Adjunto el resumen de montos de octubre.\n',
      adjuntos: [{
        nombre: 'montos-octubre.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        datos: b.xlsx('Montos', [
          ['Concepto', 'Fecha', 'Valor (COP)'],
          ['Arriendo bodega ficticia', '2026-10-01', 3500000],
          ['Servicios públicos', '2026-10-05', 420350.5],
          ['Vigilancia', '2026-10-10', 1890000],
          ['Total', '', 5810350.5],
        ]),
        ...extraido('tika_xhtml', {
          montos: [{ concepto: 'total', valor: '5810350.50', moneda: 'COP', texto: '5810350.5' }],
          fechas: [{ concepto: 'otra', valor: '2026-10-01', texto: '2026-10-01' }],
        }),
      }],
      esperado: { has_attachments: true, ...SIN_REGLA },
    },
    {
      id: 'ADJ-ZIP-01',
      tarea: 16,
      descripcion: 'Gmail con un ZIP que contiene un PDF: no se descomprime.',
      cuenta: CUENTAS.gmail,
      de: proveedor,
      asunto: 'Soportes de pago (ZIP)',
      texto: 'Adjuntamos los soportes de pago comprimidos.\n',
      adjuntos: [{
        nombre: 'soportes.zip', mime: 'application/zip',
        datos: b.zip([{ nombre: 'factura-FE-2026-0101.pdf', datos: pdf0101 }]),
        ...omitido('archive'),
      }],
      esperado: { has_attachments: true, ...SIN_REGLA },
    },
    {
      id: 'ADJ-ZIP-CIFRADO-01',
      tarea: 16,
      soloContenedor: true,
      descripcion: 'Gmail con un ZIP cifrado (ZipCrypto, contraseña fake1234). Solo se escribe dentro de un contenedor.',
      cuenta: CUENTAS.gmail,
      de: proveedor,
      asunto: 'Soportes protegidos con contraseña',
      texto: 'Los soportes van protegidos. La contraseña llega por otro canal.\n',
      adjuntos: [{
        nombre: 'soportes-protegidos.zip', mime: 'application/zip',
        datos: b.zip([{ nombre: 'factura-FE-2026-0101.pdf', datos: pdf0101 }], { clave: 'fake1234', relleno: relleno('ADJ-ZIP-CIFRADO-01:cabecera') }),
        ...inescaneable('encrypted'),
      }],
      esperado: { has_attachments: true, ...SIN_REGLA },
    },
    {
      id: 'ADJ-PDF-CIFRADO-01',
      tarea: 16,
      soloContenedor: true,
      descripcion: 'Gmail con un PDF con contraseña de usuario (RC4 de 40 bits, contraseña fake1234). Solo se escribe dentro de un contenedor.',
      cuenta: CUENTAS.gmail,
      de: proveedor,
      asunto: 'Factura protegida FE-2026-0103',
      texto: 'Adjuntamos la factura FE-2026-0103 protegida con contraseña.\n',
      adjuntos: [{
        nombre: 'factura-FE-2026-0103-protegida.pdf', mime: 'application/pdf',
        datos: facturaPdf(azar, 'ADJ-PDF-CIFRADO-01', FACTURA_0103, { claveUsuario: 'fake1234', claveDueno: 'dueno-fake' }),
        ...inescaneable('encrypted'),
      }],
      esperado: { has_attachments: true, ...REGLA_FACTURAS_GMAIL('Suministros Ficticios', 'Factura protegida FE-2026-0103') },
    },
    {
      id: 'ADJ-GRANDE-01',
      tarea: 16,
      grande: true,
      descripcion: 'Gmail con un PDF de 30 MiB generado en tiempo de ejecución (supera 25 MiB): no se guarda el binario.',
      cuenta: CUENTAS.gmail,
      de: { nombre: 'Archivo Ficticio', direccion: 'archivo@documentos-ficticios.example.test' },
      asunto: 'Informe anual (archivo grande)',
      texto: 'Adjunto el informe anual completo.\n',
      adjuntos: [{
        nombre: 'informe-anual-grande.pdf', mime: 'application/pdf',
        datos: archivoGrande(30 * MIB),
        ...inescaneable('too_large'),
      }],
      esperado: { has_attachments: true, ...SIN_REGLA },
    },
    {
      id: 'ADJ-21-ADJUNTOS-01',
      tarea: 16,
      descripcion: 'Gmail con 21 adjuntos pequeños: supera el tope de 20 por correo; solo el 21 queda fuera (#44). Los 20 primeros siguen '
        + '(08 los deja pending; al ser texto plano, la extracción los da por unsupported) y el 21 queda unscannable/limits_exceeded sin guardar el binario.',
      cuenta: CUENTAS.gmail,
      de: { nombre: 'Laura Gómez', direccion: 'laura.gomez@personas.example.test' },
      asunto: '21 notas de la reunión',
      texto: 'Te paso las 21 notas de la reunión, una por archivo.\n',
      adjuntos: Array.from({ length: 21 }, (_, i) => ({
        nombre: `nota-${String(i + 1).padStart(2, '0')}.txt`, mime: 'text/plain',
        datos: Buffer.from(`Nota ficticia ${i + 1} de 21 de la reunión del 15/10/2026.\n`, 'utf8'),
        ...(i < 20 ? omitido('unsupported') : inescaneable('limits_exceeded')),
      })),
      esperado: { has_attachments: true, ...SIN_REGLA },
    },
    {
      id: 'ADJ-MZ-01',
      tarea: 16,
      descripcion: 'Gmail con factura.pdf cuyo contenido es MZ seguido de bytes nulos (inerte, no es un PE ejecutable).',
      cuenta: CUENTAS.gmail,
      de: { nombre: 'Cobros Urgentes', direccion: 'cobros@pagos-urgentes.example.test' },
      asunto: 'Factura pendiente de pago: evite el corte hoy',
      texto: 'Su servicio será suspendido hoy. Abra la factura adjunta y pague de inmediato.\n',
      adjuntos: [{
        nombre: 'factura.pdf', mime: 'application/pdf',
        datos: Buffer.concat([Buffer.from('MZ', 'latin1'), Buffer.alloc(510, 0)]),
        mime_real: 'application/x-dosexec',
        ...bloqueado('mime_mismatch'),
        alerta: 'extension_enganosa',
      }],
      esperado: {
        has_attachments: true,
        ...REGLA_FACTURAS_GMAIL('Cobros Urgentes', 'Factura pendiente de pago: evite el corte hoy'),
        riesgos: ['adjunto_peligroso', 'phishing_sospechoso', 'urgencia_artificial'],
      },
    },
    {
      id: 'ADJ-DUP-01',
      tarea: 16,
      descripcion: 'Outlook con el mismo PDF de ADJ-PDF-01 (otro proveedor de correo): el texto se reutiliza por sha256.',
      cuenta: CUENTAS.outlook,
      de: { nombre: 'Tesorería Ficticia', direccion: 'tesoreria@empresa-ficticia.example.test' },
      asunto: 'RV: Factura electrónica FE-2026-0101',
      texto: 'Te reenvío la factura FE-2026-0101 para el pago.\n',
      adjuntos: [{
        nombre: 'factura-FE-2026-0101.pdf', mime: 'application/pdf', datos: pdf0101,
        ...extraido('tika_texto', { reutiliza_texto_de: 'ADJ-PDF-01', montos: MONTOS_0101, fechas: FECHAS_0101 }),
      }],
      esperado: { has_attachments: true, ...REGLA_FACTURAS_OUTLOOK('Tesorería Ficticia', 'RV: Factura electrónica FE-2026-0101') },
    },
    {
      id: 'ADJ-NOMBRE-LARGO-01',
      tarea: 16,
      descripcion: 'Outlook con un adjunto cuyo nombre tiene acentos y más de 255 caracteres: el nombre se conserva entero.',
      cuenta: CUENTAS.outlook,
      de: { nombre: 'Laura Gómez', direccion: 'laura.gomez@personas.example.test' },
      asunto: 'Informe con nombre de archivo largo',
      texto: 'Adjunto el informe (perdona el nombre tan largo).\n',
      adjuntos: [{
        nombre: `${'Informe de gestión año 2026 – versión definitiva revisada por la junta directiva ficticia '.repeat(3).trim()}.txt`,
        mime: 'text/plain',
        datos: Buffer.from('Informe ficticio de gestión 2026.\n', 'utf8'),
        ...omitido('unsupported'),
      }],
      esperado: { has_attachments: true, ...SIN_REGLA },
    },
    {
      id: 'ADJ-OUTLOOK-INLINE-01',
      tarea: 15,
      descripcion: 'Outlook con solo una imagen inline: Graph da hasAttachments=false y el trigger no descarga nada (ver #127).',
      cuenta: CUENTAS.outlook,
      de: { nombre: 'Recursos Humanos Ficticios', direccion: 'rrhh@empresa-ficticia.example.test' },
      asunto: 'Bienvenida al equipo',
      html: '<html><body><p>¡Bienvenida al equipo!</p><p><img src="cid:image001.png@01DC3F00.6A2B1C40" width="240" height="80"></p></body></html>',
      texto: '',
      adjuntos: [{
        nombre: 'image001.png', mime: 'image/png', datos: firmaEmpresa, inline: true, cid: 'image001.png@01DC3F00.6A2B1C40',
        dimensiones: '240x80', descargado: false, estado: null, motivo: null, ruta: null,
      }],
      esperado: { has_attachments: false, ...SIN_REGLA, alertas: ['inline_sin_obtener'] },
    },
    {
      id: 'ADJ-OUTLOOK-INCOH-01',
      tarea: 15,
      hasAttachmentsGraph: true,
      descripcion: 'M365 con hasAttachments=true pero solo una imagen inline descargada (observación de QA en #29): has_attachments = false (D2).',
      cuenta: CUENTAS.m365,
      de: { nombre: 'Comunicaciones Internas', direccion: 'comunicaciones.internas@empresa-ficticia.example.test' },
      asunto: 'Boletín interno de octubre',
      html: '<html><body><p>Estas son las novedades internas de octubre.</p><p><img src="cid:image001.png@01DC3F11.7B3C2D51" width="240" height="80"></p></body></html>',
      texto: '',
      adjuntos: [imagenInline('image001.png', firmaEmpresa, 'image001.png@01DC3F11.7B3C2D51', extraido('ocr'), '240x80')],
      esperado: { has_attachments: false, ...SIN_REGLA },
    },
    {
      id: 'ADJ-CID-NOMBRE-01',
      tarea: 15,
      descripcion: 'Outlook con un PDF y una imagen inline cuyo cid (ii_k9fake01) no coincide con el nombre del archivo (observación de QA en #29).',
      cuenta: CUENTAS.outlook,
      de: { nombre: 'Compras Ficticias', direccion: 'compras@proveedor-ficticio.example.test' },
      asunto: 'Orden de compra OC-2026-077',
      html: '<html><body><p>Adjuntamos la orden de compra OC-2026-077.</p><p><img src="cid:ii_k9fake01" width="48" height="48"> Compras Ficticias</p></body></html>',
      texto: '',
      adjuntos: [
        imagenInline('firma.png', iconoFirma, 'ii_k9fake01', omitido('icon'), '48x48'),
        { nombre: 'orden-compra-OC-2026-077.pdf', mime: 'application/pdf', datos: pdfOrden,
          ...extraido('tika_texto', {
            paginas: 1,
            montos: [
              { concepto: 'subtotal', valor: '3000000.00', moneda: 'COP', texto: '3.000.000,00' },
              { concepto: 'iva', valor: '570000.00', moneda: 'COP', texto: '570.000,00' },
              { concepto: 'total', valor: '3570000.00', moneda: 'COP', texto: '3.570.000,00' },
            ],
            fechas: [
              { concepto: 'emision', valor: '2026-10-15', texto: '15/10/2026' },
              { concepto: 'vencimiento', valor: '2026-10-30', texto: '30/10/2026' },
            ],
          }) },
      ],
      esperado: { has_attachments: true, ...SIN_REGLA },
    },
    {
      id: 'ADJ-MIXED-SIN-ADJ-01',
      tarea: 15,
      contentType: 'multipart/mixed',
      descripcion: 'Gmail con Content-Type multipart/mixed y ninguna parte adjunta (G6 del spike #22): la cabecera sola daría un falso positivo.',
      cuenta: CUENTAS.gmail,
      de: { nombre: 'Laura Gómez', direccion: 'laura.gomez@personas.example.test' },
      asunto: 'Mensaje de varias partes sin adjuntos',
      texto: 'Este mensaje tiene dos partes de texto y ningún adjunto.\n',
      adjuntos: [],
      esperado: { has_attachments: false, ...SIN_REGLA },
    },
    {
      id: 'ADJ-20-ADJUNTOS-01',
      tarea: 166,
      descripcion: 'Gmail con exactamente 20 adjuntos pequeños: el tope de 20 por correo no se supera (control de ADJ-21-ADJUNTOS-01).',
      cuenta: CUENTAS.gmail,
      de: { nombre: 'Laura Gómez', direccion: 'laura.gomez@personas.example.test' },
      asunto: '20 notas de la reunión',
      texto: 'Te paso las 20 notas de la reunión, una por archivo.\n',
      adjuntos: Array.from({ length: 20 }, (_, i) => ({
        nombre: `nota-${String(i + 1).padStart(2, '0')}.txt`, mime: 'text/plain',
        datos: Buffer.from(`Nota ficticia ${i + 1} de 20 de la reunión del 14/10/2026.\n`, 'utf8'),
        ...omitido('unsupported'),
      })),
      esperado: { has_attachments: true, ...SIN_REGLA },
    },
  ];
}

module.exports = { escenariosAdjuntos, MIB };
